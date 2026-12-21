import { randomUUID } from "node:crypto"
import { Activity, StrictMode } from "react"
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
  RouterContextProvider,
  RouterProvider,
} from "@tanstack/react-router"
import { AxiosHeaders } from "axios"
import { LazyMotion, domAnimation } from "framer-motion"
import { I18nextProvider } from "react-i18next"
import { renderToString } from "react-dom/server"
import { http, HttpResponse } from "msw"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import i18n from "@/i18n/config"
import enAuth from "@/i18n/locales/en/auth.json"
import enCommon from "@/i18n/locales/en/common.json"
import ruAuth from "@/i18n/locales/ru/auth.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"
import ResetPassword from "../ResetPassword"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"
import { analyzePasswordStrength } from "@/utils/passwordStrength"

const EXAMPLE_PASSWORD = ["Example", "Pass", "123!"].join("")
const LEGACY_TOKEN_TTL_MS = 45 * 60 * 1000

const tAuth = (key: string) => i18n.t(`auth:${key}`)
const matchText = (text: string) => (content: string) => content.startsWith(text)
const passwordInput = () => screen.getByLabelText(matchText(tAuth("fields.password")))
const confirmInput = () => screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))

vi.mock("@zxcvbn-ts/core", () => ({
  ZxcvbnFactory: class {
    check() {
      return { score: 3, feedback: { warning: "", suggestions: [] } }
    }
  },
}))
vi.mock("@zxcvbn-ts/language-common", () => ({ adjacencyGraphs: {}, dictionary: {} }))
vi.mock("@zxcvbn-ts/language-en", () => ({ dictionary: {}, translations: { locale: "en" } }))
vi.mock("@zxcvbn-ts/language-ru", () => ({ dictionary: {}, translations: { locale: "ru" } }))

type ResetTestRouter = ReturnType<typeof createRouter>
type ResetNavigateOptions = Parameters<ResetTestRouter["navigate"]>[0]
type RouterBeforeRender = (router: Pick<ResetTestRouter, "navigate" | "load" | "history">) => void
type MemoryResetRouter = Awaited<ReturnType<typeof renderMemoryResetRoute>>

function mockBreachRange() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response("", { status: 200 }))
}

function installViewTransitionSpy() {
  const originalDescriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition")
  const spy = vi.fn(
    (callbackOrOptions?: ViewTransitionUpdateCallback | StartViewTransitionOptions) => {
      const update =
        typeof callbackOrOptions === "function" ? callbackOrOptions : callbackOrOptions?.update
      const done = Promise.resolve().then(() => update?.())
      const transition: ViewTransition = {
        finished: done,
        ready: Promise.resolve(),
        updateCallbackDone: done,
        skipTransition: () => undefined,
        types: new Set<string>(),
      }
      return transition
    }
  )
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    writable: true,
    value: spy,
  })
  return {
    spy,
    restore: () => {
      if (originalDescriptor) {
        Object.defineProperty(document, "startViewTransition", originalDescriptor)
      } else {
        Reflect.deleteProperty(document, "startViewTransition")
      }
    },
  }
}

function interceptResetSuccess(payloads: unknown[]) {
  server.use(
    http.post("*/password/reset", async ({ request }) => {
      payloads.push(await request.json())
      return HttpResponse.json({ ok: true })
    })
  )
}

async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>) {
  await user.type(passwordInput(), EXAMPLE_PASSWORD)
  await user.type(confirmInput(), EXAMPLE_PASSWORD)
  await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
}

function extractStateUpdater(
  options: ResetNavigateOptions | undefined
): (previous: Record<string, unknown>) => Record<string, unknown> {
  const candidate = (options as { state?: unknown } | undefined)?.state
  if (typeof candidate !== "function") {
    throw new Error("Expected navigation state updater function")
  }
  return candidate as (previous: Record<string, unknown>) => Record<string, unknown>
}

function createResetRouteTree(includeAltChild = false) {
  const rootRoute = createRootRoute({ component: Outlet })
  const previousRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/previous",
    component: () => <div>previous page</div>,
  })
  const pageRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/reset",
    component: ResetPassword,
  })
  if (includeAltChild) {
    const altChildRoute = createRoute({
      getParentRoute: () => pageRoute,
      path: "alt",
      component: () => null,
    })
    return rootRoute.addChildren([previousRoute, pageRoute.addChildren([altChildRoute])])
  }
  return rootRoute.addChildren([previousRoute, pageRoute])
}

async function renderMemoryResetRoute(
  initialEntries: string[],
  beforeRender?: RouterBeforeRender,
  strictMode = false,
  options: {
    defaultViewTransition?: boolean
    afterLoad?: () => void
    i18nInstance?: Awaited<ReturnType<typeof createSyncI18n>>
  } = {}
) {
  const router = createRouter({
    routeTree: createResetRouteTree(),
    history: createMemoryHistory({ initialEntries }),
    ...(options.defaultViewTransition ? { defaultViewTransition: true } : {}),
  })
  await router.load()
  beforeRender?.(router)
  await router.load()
  options.afterLoad?.()
  const routerElement = <RouterProvider router={router} />
  const localized = options.i18nInstance ? (
    <I18nextProvider i18n={options.i18nInstance}>{routerElement}</I18nextProvider>
  ) : (
    routerElement
  )
  const tree = strictMode ? <StrictMode>{localized}</StrictMode> : localized
  render(tree)
  return router
}

async function renderBrowserResetRoute(
  history: ReturnType<typeof createBrowserHistory>,
  beforeRender?: RouterBeforeRender,
  includeAltChild = false
) {
  const router = createRouter({
    routeTree: createResetRouteTree(includeAltChild),
    history,
  })
  await router.load()
  beforeRender?.(router)
  await router.load()
  render(<RouterProvider router={router} />)
  return router
}

function saveBrowserLocation() {
  const originalState: unknown = window.history.state
  const originalHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
  return () => {
    window.history.replaceState(originalState, "", originalHref)
  }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  server.resetHandlers()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe("ResetPassword legacy migration observer guards", () => {
  it("ignores a replacement that still carries an empty token query parameter", async () => {
    const token = `observer-empty-query-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const replacementKey = `empty-query-${randomUUID()}`
      const replacementState = {
        ...stateUpdater(sourceState),
        key: replacementKey,
        __TSR_key: replacementKey,
      }

      act(() => {
        window.history.replaceState(replacementState, "", "/reset?token=")
      })
      await waitFor(() => {
        expect(router.history.location.search).toBe("?token=")
        expect(router.state.location.state.__TSR_key).toBe(replacementKey)
      })

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("ignores a hash-prefixed legacy fragment replacement and still accepts the real clean replacement", async () => {
    const token = `observer-hash-prefix-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const sourceKey = sourceState.__TSR_key ?? sourceState.key
      const firstReplacementState = {
        ...stateUpdater(sourceState),
        key: sourceKey,
        __TSR_key: sourceKey,
      }

      act(() => {
        window.history.replaceState(firstReplacementState, "", "/reset#legacy-token=ignored")
      })
      await waitFor(() => expect(router.state.location.hash).toBe("legacy-token=ignored"))

      const cleanKey = `clean-${randomUUID()}`
      const cleanState = {
        ...stateUpdater(sourceState),
        key: cleanKey,
        __TSR_key: cleanKey,
      }
      act(() => {
        window.history.replaceState(cleanState, "", "/reset")
      })
      await waitFor(() => {
        expect(router.state.location.hash).toBe("")
        expect(router.state.location.state.__TSR_key).toBe(cleanKey)
      })

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token }])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("ignores an unprefixed legacy fragment replacement from custom history parsing and accepts the clean replacement", async () => {
    const token = `observer-unprefixed-hash-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      const initialKey = `custom-init-${randomUUID()}`
      window.history.replaceState(
        { key: initialKey, __TSR_key: initialKey, __TSR_index: 0 },
        "",
        `/reset?token=${encodeURIComponent(token)}`
      )
      history = createBrowserHistory({
        parseLocation: () => {
          const pathname = window.location.pathname
          const search = window.location.search
          const rawHash = window.location.hash
          const hash = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash
          const currentState = (window.history.state ?? {}) as {
            key?: string
            __TSR_key?: string
            __TSR_index?: number
          }
          return {
            href: `${pathname}${search}${rawHash}`,
            pathname,
            search,
            hash,
            state: {
              ...currentState,
              __TSR_index:
                typeof currentState.__TSR_index === "number" ? currentState.__TSR_index : 0,
            },
          }
        },
      })
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const sourceKey = sourceState.__TSR_key ?? sourceState.key
      const firstReplacementState = {
        ...stateUpdater(sourceState),
        key: sourceKey,
        __TSR_key: sourceKey,
        resetPasswordToken: token,
      }

      act(() => {
        window.history.replaceState(firstReplacementState, "", "/reset#legacy-token=ignored")
      })
      await waitFor(() => expect(router.history.location.hash).toBe("legacy-token=ignored"))

      const cleanKey = `clean-${randomUUID()}`
      const cleanState = {
        ...stateUpdater(sourceState),
        key: cleanKey,
        __TSR_key: cleanKey,
      }
      act(() => {
        window.history.replaceState(cleanState, "", "/reset")
      })
      await waitFor(() => {
        expect(router.history.location.hash).toBe("")
        expect(router.state.location.state.__TSR_key).toBe(cleanKey)
      })

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token }])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("ignores a replacement missing a history entry key and preserves source capture for the original entry", async () => {
    const token = `observer-missing-key-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const keylessState = { ...stateUpdater(sourceState) }
      delete keylessState.key
      delete keylessState.__TSR_key

      act(() => {
        window.history.replaceState(keylessState, "", "/reset")
      })
      await waitFor(() => {
        expect(router.state.location.search).not.toHaveProperty("token")
        expect(router.state.location.state.key).toBeUndefined()
        expect(router.state.location.state.__TSR_key).toBeUndefined()
      })

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      act(() => {
        window.history.replaceState(
          {
            key: sourceState.key,
            __TSR_key: sourceState.__TSR_key,
            __TSR_index: sourceState.__TSR_index,
          },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(sourceState.__TSR_key))

      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token }])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })
})

describe("ResetPassword legacy migration completion and destination verification", () => {
  it("disables browser view transitions while migrating a legacy query link", async () => {
    const token = `no-view-transition-${randomUUID()}`
    const payloads: unknown[] = []
    const viewTransition = installViewTransitionSpy()
    let router: MemoryResetRouter | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      const mountedRouter = await renderMemoryResetRoute(
        [`/reset?token=${encodeURIComponent(token)}`],
        undefined,
        false,
        {
          defaultViewTransition: true,
          afterLoad: () => viewTransition.spy.mockClear(),
        }
      )
      router = mountedRouter

      await waitFor(() => expect(mountedRouter.state.location.search).not.toHaveProperty("token"))
      expect(viewTransition.spy).not.toHaveBeenCalled()

      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token }])
    } finally {
      viewTransition.restore()
      cleanup()
      router?.history.destroy()
    }
  })

  it("clears source capture when migration settles without replacing the URL", async () => {
    const token = `no-replace-settle-${randomUUID()}`
    const payloads: unknown[] = []
    let resolveMigration!: () => void
    let migrationStarted = false
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let router: MemoryResetRouter | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      const mountedRouter = await renderMemoryResetRoute(
        [`/reset?token=${encodeURIComponent(token)}`],
        (candidate) => {
          vi.spyOn(candidate, "navigate").mockImplementation(() => {
            migrationStarted = true
            return pendingMigration
          })
        }
      )
      router = mountedRouter

      await waitFor(() => expect(migrationStarted).toBe(true))

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      router?.history.destroy()
    }
  })

  it("ignores a superseded migration that resolves while a newer migration has not yet replaced the URL", async () => {
    const olderToken = `superseded-old-${randomUUID()}`
    const newerToken = `superseded-new-${randomUUID()}`
    const payloads: unknown[] = []
    let resolveOlder!: () => void
    let resolveNewer!: () => void
    let newerOptions: ResetNavigateOptions | undefined
    let realNavigate!: ResetTestRouter["navigate"]
    let callCount = 0
    const olderPromise = new Promise<void>((resolve) => {
      resolveOlder = resolve
    })
    const newerPromise = new Promise<void>((resolve) => {
      resolveNewer = resolve
    })
    let router: MemoryResetRouter | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      const mountedRouter = await renderMemoryResetRoute(
        [`/reset?token=${encodeURIComponent(olderToken)}`],
        (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            callCount += 1
            if (callCount === 1) return olderPromise
            newerOptions = options
            return newerPromise
          })
        }
      )
      router = mountedRouter

      await waitFor(() => expect(callCount).toBe(1))

      await act(async () => {
        mountedRouter.history.push(`/reset?token=${encodeURIComponent(newerToken)}`, {})
      })
      await waitFor(() => expect(callCount).toBe(2))
      expect(newerOptions).toBeDefined()

      await act(async () => {
        resolveOlder()
        await olderPromise
      })

      await act(async () => {
        await realNavigate(newerOptions!)
        resolveNewer()
        await newerPromise
      })

      await waitFor(() => expect(mountedRouter.state.location.search).not.toHaveProperty("token"))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()

      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token: newerToken }])
    } finally {
      cleanup()
      resolveOlder()
      resolveNewer()
      router?.history.destroy()
    }
  })

  it("rejects caching when navigation settles via PUSH instead of an observed REPLACE on a legacy-key entry", async () => {
    const token = `push-instead-of-replace-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    const legacyKey = `legacy-key-${randomUUID()}`
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(
        { key: legacyKey },
        "",
        `/reset?token=${encodeURIComponent(token)}`
      )
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const pushedKey = `pushed-${randomUUID()}`

      await act(async () => {
        window.history.pushState(
          { ...stateUpdater(sourceState), key: pushedKey, __TSR_key: pushedKey },
          "",
          "/reset"
        )
        expect(router.state.location.state.__TSR_key).toBe(pushedKey)
        resolveMigration()
        await pendingMigration
      })

      expect(router.state.location.search).not.toHaveProperty("token")
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()

      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("rejects caching when router state destination key lags behind the observed replacement history key", async () => {
    const token = `lagging-destination-key-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    const sourceKey = `source-key-${randomUUID()}`
    let resolveMigration!: () => void
    let resolveDeferredLoad!: () => void
    let deferNextLoad = false
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    const deferredLoad = new Promise<void>((resolve) => {
      resolveDeferredLoad = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(
        { key: sourceKey },
        "",
        `/reset?token=${encodeURIComponent(token)}`
      )
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        const realLoad = candidate.load.bind(candidate)
        vi.spyOn(candidate, "load").mockImplementation(async (opts) => {
          if (deferNextLoad) await deferredLoad
          return realLoad(opts)
        })
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const laggingKey = `lagging-${randomUUID()}`
      const observedKey = `observed-${randomUUID()}`

      await act(async () => {
        window.history.pushState(
          { ...stateUpdater(sourceState), key: laggingKey, __TSR_key: laggingKey },
          "",
          "/reset"
        )
        deferNextLoad = true
        window.history.replaceState(
          { ...stateUpdater(sourceState), key: observedKey, __TSR_key: observedKey },
          "",
          "/reset"
        )
        expect(router.state.location.state.__TSR_key).toBe(laggingKey)
        expect(router.history.location.state.__TSR_key).toBe(observedKey)
        resolveMigration()
        await pendingMigration
      })

      deferNextLoad = false
      await act(async () => {
        resolveDeferredLoad()
        await deferredLoad
      })

      act(() => {
        window.history.replaceState({ key: laggingKey, __TSR_key: laggingKey }, "", "/reset")
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(laggingKey))

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      resolveDeferredLoad()
      history?.destroy()
      restoreLocation()
    }
  })

  it("rejects caching when live history entry key advances past the observed replacement before completion", async () => {
    const token = `advanced-history-key-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let resolveDeferredLoad!: () => void
    let deferNextLoad = false
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    const deferredLoad = new Promise<void>((resolve) => {
      resolveDeferredLoad = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        const realLoad = candidate.load.bind(candidate)
        vi.spyOn(candidate, "load").mockImplementation(async (opts) => {
          if (deferNextLoad) await deferredLoad
          return realLoad(opts)
        })
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const observedKey = `observed-${randomUUID()}`
      const advancedKey = `advanced-${randomUUID()}`

      act(() => {
        window.history.replaceState(
          { ...stateUpdater(sourceState), key: observedKey, __TSR_key: observedKey },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(observedKey))

      deferNextLoad = true
      await act(async () => {
        window.history.replaceState(
          { ...stateUpdater(sourceState), key: advancedKey, __TSR_key: advancedKey },
          "",
          "/reset"
        )
        expect(router.state.location.state.__TSR_key).toBe(observedKey)
        expect(router.history.location.state.__TSR_key).toBe(advancedKey)
        resolveMigration()
        await pendingMigration
      })

      deferNextLoad = false
      await act(async () => {
        resolveDeferredLoad()
        await deferredLoad
      })

      act(() => {
        window.history.replaceState(
          {
            key: observedKey,
            __TSR_key: observedKey,
            __TSR_index: sourceState.__TSR_index,
          },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(observedKey))

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      resolveDeferredLoad()
      history?.destroy()
      restoreLocation()
    }
  })

  it("rejects caching when the destination history state drops the migration marker before completion", async () => {
    const token = `dropped-marker-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const observedKey = `observed-${randomUUID()}`

      act(() => {
        window.history.replaceState(
          { ...stateUpdater(sourceState), key: observedKey, __TSR_key: observedKey },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(observedKey))

      act(() => {
        window.history.replaceState(
          {
            key: observedKey,
            __TSR_key: observedKey,
            __TSR_index: sourceState.__TSR_index,
          },
          "",
          "/reset"
        )
      })
      await waitFor(() =>
        expect(
          (router.state.location.state as { __resetPasswordMigration?: string })
            .__resetPasswordMigration
        ).toBeUndefined()
      )

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("rejects caching when the destination pathname diverges from the migration target path", async () => {
    const token = `diverged-pathname-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(
        history,
        (candidate) => {
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            capturedOptions = options
            return pendingMigration
          })
        },
        true
      )

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const observedKey = `observed-${randomUUID()}`
      const migratedState = {
        ...stateUpdater(sourceState),
        key: observedKey,
        __TSR_key: observedKey,
      }

      act(() => {
        window.history.replaceState(migratedState, "", "/reset")
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(observedKey))

      act(() => {
        window.history.replaceState(migratedState, "", "/reset/alt")
      })
      await waitFor(() => expect(router.state.location.pathname).toBe("/reset/alt"))

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("rejects caching when live history index diverges from the source entry index before completion", async () => {
    const token = `diverged-index-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let resolveDeferredLoad!: () => void
    let deferNextLoad = false
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    const deferredLoad = new Promise<void>((resolve) => {
      resolveDeferredLoad = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        const realLoad = candidate.load.bind(candidate)
        vi.spyOn(candidate, "load").mockImplementation(async (opts) => {
          if (deferNextLoad) await deferredLoad
          return realLoad(opts)
        })
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const observedKey = `observed-${randomUUID()}`
      const migratedState = {
        ...stateUpdater(sourceState),
        key: observedKey,
        __TSR_key: observedKey,
      }

      act(() => {
        window.history.replaceState(migratedState, "", "/reset")
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(observedKey))

      deferNextLoad = true
      const divergedIndex = Number(sourceState.__TSR_index ?? 0) + 10
      await act(async () => {
        window.history.replaceState(
          {
            ...migratedState,
            __TSR_index: divergedIndex,
          },
          "",
          "/reset"
        )
        expect(router.state.location.state.__TSR_key).toBe(observedKey)
        expect(router.history.location.state.__TSR_key).toBe(observedKey)
        expect(router.history.location.state.__TSR_index).toBe(divergedIndex)
        resolveMigration()
        await pendingMigration
      })

      deferNextLoad = false
      await act(async () => {
        resolveDeferredLoad()
        await deferredLoad
      })

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      resolveDeferredLoad()
      history?.destroy()
      restoreLocation()
    }
  })

  it("does not cache a legacy transit token when a canonical fragment token is present", async () => {
    const canonicalToken = `canonical-${randomUUID()}`
    const legacyToken = `legacy-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(
        null,
        "",
        `/reset#token=${encodeURIComponent(canonicalToken)}&legacy-token=${encodeURIComponent(legacyToken)}`
      )
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history)

      await waitFor(() =>
        expect(router.state.location.hash).toBe(`token=${encodeURIComponent(canonicalToken)}`)
      )
      const migratedState = { ...router.history.location.state }

      act(() => {
        window.history.replaceState(
          {
            key: migratedState.key,
            __TSR_key: migratedState.__TSR_key,
            __TSR_index: migratedState.__TSR_index,
          },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.hash).toBe(""))

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      history?.destroy()
      restoreLocation()
    }
  })

  it("rejects caching when a committed replacement settles at the exact 45-minute expiry boundary", async () => {
    const token = `exact-deadline-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    const initialTime = 1_800_000_000_000
    let currentTime = initialTime
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      vi.spyOn(Date, "now").mockImplementation(() => currentTime)
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const observedKey = `deadline-${randomUUID()}`

      act(() => {
        window.history.replaceState(
          { ...stateUpdater(sourceState), key: observedKey, __TSR_key: observedKey },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(observedKey))

      currentTime = initialTime + LEGACY_TOKEN_TTL_MS
      await act(async () => {
        resolveMigration()
        await pendingMigration
        currentTime = initialTime + LEGACY_TOKEN_TTL_MS - 60_000
      })

      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("forgets a previously cached token on a reused history key once a newer token migrates from it", async () => {
    const firstToken = `reused-first-${randomUUID()}`
    const secondToken = `reused-second-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(firstToken)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history)

      await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
      const firstMigratedState = { ...router.history.location.state }
      const reusedKey = firstMigratedState.__TSR_key ?? firstMigratedState.key

      act(() => {
        window.history.replaceState(
          {
            key: reusedKey,
            __TSR_key: reusedKey,
            __TSR_index: firstMigratedState.__TSR_index,
          },
          "",
          `/reset?token=${encodeURIComponent(secondToken)}`
        )
      })
      await waitFor(() => {
        expect(router.state.location.search).not.toHaveProperty("token")
        expect(router.state.location.state.__TSR_key).not.toBe(reusedKey)
      })
      const secondMigratedState = { ...router.history.location.state }

      act(() => {
        window.history.replaceState(
          {
            key: reusedKey,
            __TSR_key: reusedKey,
            __TSR_index: firstMigratedState.__TSR_index,
          },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(reusedKey))

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])

      act(() => {
        window.history.replaceState(
          {
            key: secondMigratedState.key,
            __TSR_key: secondMigratedState.__TSR_key,
            __TSR_index: secondMigratedState.__TSR_index,
          },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
      await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token: secondToken }])
    } finally {
      cleanup()
      history?.destroy()
      restoreLocation()
    }
  })
})

describe("ResetPassword legacy migration rejection and cleanup lifecycle", () => {
  it("keeps the source key marked without retrying after an owned migration rejects", async () => {
    const token = `reject-owned-${randomUUID()}`
    let rejectMigration!: (error: Error) => void
    let callCount = 0
    let realNavigate!: ResetTestRouter["navigate"]
    const rejectedMigration = new Promise<void>((_resolve, reject) => {
      rejectMigration = reject
    })
    const handledRejection = rejectedMigration.catch(() => undefined)
    let router: MemoryResetRouter | undefined

    try {
      mockBreachRange()
      const mountedRouter = await renderMemoryResetRoute(
        [`/reset?token=${encodeURIComponent(token)}`],
        (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            callCount += 1
            if (callCount === 1) return rejectedMigration
            return realNavigate(options)
          })
        }
      )
      router = mountedRouter

      await waitFor(() => expect(callCount).toBe(1))

      await act(async () => {
        rejectMigration(new Error("migration rejected"))
        await handledRejection
      })

      await act(async () => {
        mountedRouter.history.push("/reset", {})
      })
      await waitFor(() => expect(mountedRouter.state.location.search).not.toHaveProperty("token"))

      await act(async () => {
        mountedRouter.history.back()
      })
      expect(mountedRouter.state.location.search).toHaveProperty("token", token)
      expect(callCount).toBe(1)
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })

  it("ignores a superseded migration rejection while a newer migration is still pending", async () => {
    const olderToken = `reject-superseded-old-${randomUUID()}`
    const newerToken = `reject-superseded-new-${randomUUID()}`
    const payloads: unknown[] = []
    let rejectOlder!: (error: Error) => void
    let resolveNewer!: () => void
    let newerOptions: ResetNavigateOptions | undefined
    let realNavigate!: ResetTestRouter["navigate"]
    let callCount = 0
    const olderPromise = new Promise<void>((_resolve, reject) => {
      rejectOlder = reject
    })
    const handledOlder = olderPromise.catch(() => undefined)
    const newerPromise = new Promise<void>((resolve) => {
      resolveNewer = resolve
    })
    let router: MemoryResetRouter | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      const mountedRouter = await renderMemoryResetRoute(
        [`/reset?token=${encodeURIComponent(olderToken)}`],
        (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            callCount += 1
            if (callCount === 1) return olderPromise
            newerOptions = options
            return newerPromise
          })
        }
      )
      router = mountedRouter

      await waitFor(() => expect(callCount).toBe(1))

      await act(async () => {
        mountedRouter.history.push(`/reset?token=${encodeURIComponent(newerToken)}`, {})
      })
      await waitFor(() => expect(callCount).toBe(2))
      expect(newerOptions).toBeDefined()

      await act(async () => {
        rejectOlder(new Error("superseded migration failed"))
        await handledOlder
      })

      await act(async () => {
        await realNavigate(newerOptions!)
        resolveNewer()
        await newerPromise
      })

      await waitFor(() => expect(mountedRouter.state.location.search).not.toHaveProperty("token"))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()

      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token: newerToken }])
    } finally {
      cleanup()
      resolveNewer()
      router?.history.destroy()
    }
  })

  it("stops observing history once the first matching replacement commits while navigation stays pending", async () => {
    const token = `stop-after-first-replace-${randomUUID()}`
    const payloads: unknown[] = []
    const restoreLocation = saveBrowserLocation()
    let resolveMigration!: () => void
    let capturedOptions: ResetNavigateOptions | undefined
    const pendingMigration = new Promise<void>((resolve) => {
      resolveMigration = resolve
    })
    let history: ReturnType<typeof createBrowserHistory> | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      window.history.replaceState(null, "", `/reset?token=${encodeURIComponent(token)}`)
      history = createBrowserHistory()
      const router = await renderBrowserResetRoute(history, (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          capturedOptions = options
          return pendingMigration
        })
      })

      await waitFor(() => expect(capturedOptions).toBeDefined())
      const stateUpdater = extractStateUpdater(capturedOptions)
      const sourceState = { ...router.history.location.state }
      const firstKey = `first-observed-${randomUUID()}`
      const secondKey = `second-external-${randomUUID()}`

      act(() => {
        window.history.replaceState(
          { ...stateUpdater(sourceState), key: firstKey, __TSR_key: firstKey },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(firstKey))

      act(() => {
        window.history.replaceState(
          { ...stateUpdater(sourceState), key: secondKey, __TSR_key: secondKey },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(router.state.location.state.__TSR_key).toBe(secondKey))

      await act(async () => {
        resolveMigration()
        await pendingMigration
      })

      expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      await fillAndSubmit(user)
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      resolveMigration()
      history?.destroy()
      restoreLocation()
    }
  })

  it("retains an in-flight migration observer across StrictMode effect replay when navigation is deferred", async () => {
    const token = `strictmode-deferred-${randomUUID()}`
    const payloads: unknown[] = []
    let releaseNavigation!: () => void
    let navigationRequested = false
    const navigationGate = new Promise<void>((resolve) => {
      releaseNavigation = resolve
    })
    let router: MemoryResetRouter | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      const mountedRouter = await renderMemoryResetRoute(
        [`/reset?token=${encodeURIComponent(token)}`],
        (candidate) => {
          const realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation(async (options) => {
            navigationRequested = true
            await navigationGate
            return realNavigate(options)
          })
        },
        true
      )
      router = mountedRouter

      await waitFor(() => expect(navigationRequested).toBe(true))
      expect(mountedRouter.state.location.search).toHaveProperty("token", token)

      await act(async () => {
        releaseNavigation()
        await navigationGate
      })

      await waitFor(() => expect(mountedRouter.state.location.search).not.toHaveProperty("token"))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()

      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token }])
    } finally {
      cleanup()
      releaseNavigation()
      router?.history.destroy()
    }
  })

  it("invalidates a detached migration owner on hide after a router swap so re-entering Activity scrubs the legacy URL", async () => {
    const token = `activity-hide-invalidate-${randomUUID()}`
    const history = createMemoryHistory({
      initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
    })
    const routeTree = createResetRouteTree()
    const router1 = createRouter({ routeTree, history })
    const router2 = createRouter({ routeTree, history })
    let resolveFirst!: () => void
    const pendingFirst = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })

    try {
      await router1.load()
      await router2.load()
      const firstNavigateSpy = vi.spyOn(router1, "navigate").mockReturnValue(pendingFirst)
      const secondNavigateSpy = vi.spyOn(router2, "navigate")

      const { rerender } = render(
        <RouterContextProvider router={router1}>
          <Activity mode="visible">
            <ResetPassword />
          </Activity>
        </RouterContextProvider>
      )

      await waitFor(() => expect(firstNavigateSpy).toHaveBeenCalledTimes(1))
      expect(secondNavigateSpy).toHaveBeenCalledTimes(0)

      rerender(
        <RouterContextProvider router={router2}>
          <Activity mode="visible">
            <ResetPassword />
          </Activity>
        </RouterContextProvider>
      )

      const restored = Promise.resolve().then(() => {
        rerender(
          <RouterContextProvider router={router2}>
            <Activity mode="visible">
              <ResetPassword />
            </Activity>
          </RouterContextProvider>
        )
      })

      rerender(
        <RouterContextProvider router={router2}>
          <Activity mode="hidden">
            <ResetPassword />
          </Activity>
        </RouterContextProvider>
      )

      await restored

      await waitFor(() => {
        expect(secondNavigateSpy).toHaveBeenCalledTimes(1)
        expect(history.location.search).toBe("")
      })
    } finally {
      resolveFirst()
      await Promise.allSettled([pendingFirst])
      cleanup()
      history.destroy()
    }
  })
})

describe("ResetPassword server markup, strength reset, post-submit cleanup, and errors", () => {
  // The strength analyzer loads zxcvbn through dynamic imports on first use. Load
  // both locales up front so the fake-timer tests below measure the debounce, not
  // how quickly a busy CI runner resolves the first import.
  beforeAll(async () => {
    await Promise.all([
      analyzePasswordStrength("warm-up", "ru"),
      analyzePasswordStrength("warm-up", "en"),
    ])
  })

  it("renders server markup without default password feedback or breach alerts", async () => {
    const queryClient = createTestQueryClient()
    const router = createRouter({
      routeTree: createResetRouteTree(),
      history: createMemoryHistory({ initialEntries: ["/reset"] }),
    })

    try {
      await router.load()
      const html = renderToString(
        <QueryClientProvider client={queryClient}>
          <LanguageProvider>
            <LazyMotion features={domAnimation}>
              <AppShellProvider>
                <RouterProvider router={router} />
              </AppShellProvider>
            </LazyMotion>
          </LanguageProvider>
        </QueryClientProvider>
      )

      const container = document.createElement("div")
      container.innerHTML = html
      const ui = within(container)
      expect(ui.queryByRole("alert")).toBeNull()
      expect(ui.queryByText(tAuth("reset.pwnedWarning"))).toBeNull()

      const form = container.querySelector("form")
      expect(form).not.toBeNull()
      const paragraphs = Array.from(form!.querySelectorAll("p")).map((node) => node.textContent)
      expect(paragraphs).toEqual([tAuth("register.policyHint"), tAuth("reset.linkHelp")])
    } finally {
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("clears the previous strength score immediately when the password is emptied and typed again", async () => {
    const token = `strength-reset-${randomUUID()}`
    let router: MemoryResetRouter | undefined

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      mockBreachRange()
      router = await renderMemoryResetRoute([`/reset#token=${encodeURIComponent(token)}`])

      fireEvent.change(passwordInput(), { target: { value: EXAMPLE_PASSWORD } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(screen.getByText(tAuth("register.passwordStrengthLevel.good"))).toBeInTheDocument()

      fireEvent.change(passwordInput(), { target: { value: "" } })
      fireEvent.change(passwordInput(), { target: { value: "a" } })

      expect(
        screen.queryByText(tAuth("register.passwordStrengthLevel.good"))
      ).not.toBeInTheDocument()
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })

  it("keeps the migrated history entry intact and gives the success heading tabindex -1 on submit", async () => {
    const token = `success-cleanup-${randomUUID()}`
    const payloads: unknown[] = []
    const historyActionsAfterSubmit: string[] = []
    let router: MemoryResetRouter | undefined
    let unsubscribeHistory: (() => void) | undefined

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      mockReducedMotionMatchMedia()
      mockBreachRange()
      vi.spyOn(api, "post").mockImplementation(async (_url, data) => {
        payloads.push(data)
        return {
          data: { ok: true },
          status: 200,
          statusText: "OK",
          headers: {},
          config: { headers: new AxiosHeaders() },
        }
      })
      const mountedRouter = await renderMemoryResetRoute([
        `/reset?token=${encodeURIComponent(token)}`,
      ])
      router = mountedRouter
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mountedRouter.state.location.search).not.toHaveProperty("token")

      const keyBeforeSubmit = mountedRouter.history.location.state.__TSR_key
      unsubscribeHistory = mountedRouter.history.subscribe(({ action }) => {
        historyActionsAfterSubmit.push(action.type)
      })

      fireEvent.change(passwordInput(), { target: { value: EXAMPLE_PASSWORD } })
      fireEvent.change(confirmInput(), { target: { value: EXAMPLE_PASSWORD } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
        await vi.advanceTimersByTimeAsync(0)
      })

      const successHeading = screen.getByRole("heading", {
        name: tAuth("reset.successTitle"),
      })
      expect(successHeading).toHaveAttribute("tabindex", "-1")
      expect(successHeading).toHaveFocus()
      expect(mountedRouter.history.location.state.__TSR_key).toBe(keyBeforeSubmit)
      expect(historyActionsAfterSubmit).toEqual([])
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token }])
    } finally {
      unsubscribeHistory?.()
      cleanup()
      router?.history.destroy()
    }
  })

  it("replaces the URL without view transitions and preserves unrelated search params when scrubbing on submit", async () => {
    const token = `submit-scrub-${randomUUID()}`
    const payloads: unknown[] = []
    const viewTransition = installViewTransitionSpy()
    let callCount = 0
    let realNavigate!: ResetTestRouter["navigate"]
    let router: MemoryResetRouter | undefined

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()
      const mountedRouter = await renderMemoryResetRoute(
        ["/previous", `/reset?token=${encodeURIComponent(token)}&source=email`],
        (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            callCount += 1
            if (callCount === 1) return Promise.reject(new Error("initial scrub rejected"))
            return realNavigate(options)
          })
        },
        false,
        {
          defaultViewTransition: true,
          afterLoad: () => viewTransition.spy.mockClear(),
        }
      )
      router = mountedRouter

      await waitFor(() => expect(callCount).toBe(1))
      expect(mountedRouter.state.location.search).toEqual({ token, source: "email" })

      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      await waitFor(() => expect(mountedRouter.state.location.search).toEqual({ source: "email" }))
      expect(viewTransition.spy).not.toHaveBeenCalled()
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token }])

      await act(async () => {
        mountedRouter.history.back()
      })
      expect(await screen.findByText("previous page")).toBeInTheDocument()
    } finally {
      viewTransition.restore()
      cleanup()
      router?.history.destroy()
    }
  })

  it("removes resetPasswordToken from history state when scrubbing on submit", async () => {
    const stateToken = "example-state-token"
    const payloads: unknown[] = []
    let callCount = 0
    let submitScrubPromise: Promise<void> | undefined
    let realNavigate!: ResetTestRouter["navigate"]
    const rootRoute = createRootRoute({ component: Outlet })
    const resetPasswordRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/reset-password",
      component: ResetPassword,
    })
    const history = createMemoryHistory({
      initialEntries: ["/previous", "/reset-password"],
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([resetPasswordRoute]),
      history,
    })

    try {
      interceptResetSuccess(payloads)
      mockBreachRange()
      const user = userEvent.setup()

      history.replace("/reset-password", {
        resetPasswordToken: stateToken,
        preservedFlag: "keep",
      })
      await router.load()
      realNavigate = router.navigate.bind(router)
      vi.spyOn(router, "navigate").mockImplementation((options) => {
        callCount += 1
        if (callCount === 1) return Promise.reject(new Error("initial scrub rejected"))
        const pending = realNavigate(options)
        submitScrubPromise = pending
        return pending
      })
      await router.load()
      render(<RouterProvider router={router} />)

      await waitFor(() => expect(callCount).toBe(1))
      expect(router.history.location.state).toHaveProperty("resetPasswordToken", stateToken)

      await fillAndSubmit(user)
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      await waitFor(() => expect(callCount).toBe(2))
      await act(async () => {
        await submitScrubPromise
      })

      expect("resetPasswordToken" in router.history.location.state).toBe(false)
      expect(router.history.location.state).not.toHaveProperty("resetPasswordToken")
      expect(router.state.location.state).not.toHaveProperty("resetPasswordToken")
      expect(router.history.location.state).toMatchObject({ preservedFlag: "keep" })
      expect(payloads).toEqual([{ password: EXAMPLE_PASSWORD, token: stateToken }])
    } finally {
      cleanup()
      history.destroy()
    }
  })

  it("keeps the password input valid on a form-only server error", async () => {
    const token = `root-only-error-${randomUUID()}`
    const serverMessage = "The reset link is invalid or has expired"
    let router: MemoryResetRouter | undefined

    try {
      server.use(
        http.post("*/password/reset", () =>
          HttpResponse.json({ detail: serverMessage }, { status: 400 })
        )
      )
      mockBreachRange()
      const user = userEvent.setup()
      router = await renderMemoryResetRoute([`/reset#token=${encodeURIComponent(token)}`])

      await fillAndSubmit(user)

      expect(await screen.findByRole("alert")).toHaveTextContent(serverMessage)
      expect(passwordInput()).toHaveAttribute("aria-invalid", "false")
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })

  it("renders raw server password rejection copy verbatim without translating it as a resource key", async () => {
    const token = `raw-server-copy-${randomUUID()}`
    const rawDetail = "auth:reset.title"
    let router: MemoryResetRouter | undefined

    try {
      server.use(
        http.post("*/password/reset", () =>
          HttpResponse.json(
            {
              code: "password_rejected",
              detail: rawDetail,
            },
            { status: 400 }
          )
        )
      )
      mockBreachRange()
      const user = userEvent.setup()
      router = await renderMemoryResetRoute([`/reset#token=${encodeURIComponent(token)}`])

      await fillAndSubmit(user)

      const alert = await screen.findByRole("alert")
      expect(alert).toHaveAttribute("id", "reset-password-error")
      expect(alert).toHaveTextContent(rawDetail)
      expect(passwordInput()).toHaveAttribute("aria-invalid", "true")
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })

  it("keeps a valid fragment link free of missing-token alerts after switching language", async () => {
    const token = `valid-locale-switch-${randomUUID()}`
    const isolatedI18n = createSyncI18n(
      {
        en: { auth: enAuth, common: enCommon },
        ru: { auth: ruAuth, common: ruCommon },
      },
      { ns: ["auth", "common"], defaultNS: "common" }
    )
    let router: MemoryResetRouter | undefined

    try {
      router = await renderMemoryResetRoute(
        [`/reset#token=${encodeURIComponent(token)}`],
        undefined,
        false,
        { i18nInstance: isolatedI18n }
      )
      expect(screen.getByRole("button", { name: enAuth.reset.saveButton })).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()

      await act(async () => {
        await isolatedI18n.changeLanguage("ru")
      })

      expect(screen.getByRole("button", { name: ruAuth.reset.saveButton })).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })

  it("preserves a server form error when the token disappears or changes to another token", async () => {
    const firstToken = `server-err-first-${randomUUID()}`
    const secondToken = `server-err-second-${randomUUID()}`
    const serverMessage = "Server rejected the previous reset attempt"
    let router: MemoryResetRouter | undefined

    try {
      server.use(
        http.post("*/password/reset", () =>
          HttpResponse.json({ detail: serverMessage }, { status: 400 })
        )
      )
      mockBreachRange()
      const user = userEvent.setup()
      const mountedRouter = await renderMemoryResetRoute([
        `/reset#token=${encodeURIComponent(firstToken)}`,
      ])
      router = mountedRouter

      await fillAndSubmit(user)
      expect(await screen.findByRole("alert")).toHaveTextContent(serverMessage)

      await act(async () => {
        mountedRouter.history.push("/reset", {})
      })
      await waitFor(() => expect(mountedRouter.state.location.hash).toBe(""))
      expect(screen.getByRole("alert")).toHaveTextContent(serverMessage)

      await act(async () => {
        mountedRouter.history.push(`/reset#token=${encodeURIComponent(secondToken)}`, {})
      })
      await waitFor(() =>
        expect(mountedRouter.state.location.hash).toBe(`token=${encodeURIComponent(secondToken)}`)
      )
      expect(screen.getByRole("alert")).toHaveTextContent(serverMessage)
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })

  it("re-translates an active missing-token alert when the interface language changes", async () => {
    const isolatedI18n = createSyncI18n(
      {
        en: { auth: enAuth, common: enCommon },
        ru: { auth: ruAuth, common: ruCommon },
      },
      { ns: ["auth", "common"], defaultNS: "common" }
    )
    let router: MemoryResetRouter | undefined

    try {
      router = await renderMemoryResetRoute(["/reset"], undefined, false, {
        i18nInstance: isolatedI18n,
      })
      expect(await screen.findByRole("alert")).toHaveTextContent(enAuth.reset.invalidLink)

      await act(async () => {
        await isolatedI18n.changeLanguage("ru")
      })

      expect(screen.getByRole("alert")).toHaveTextContent(ruAuth.reset.invalidLink)
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })

  it("labels the password match requirement and marks it unmet while confirmation differs", async () => {
    const token = `match-requirement-${randomUUID()}`
    let router: MemoryResetRouter | undefined

    try {
      mockBreachRange()
      const user = userEvent.setup()
      router = await renderMemoryResetRoute([`/reset#token=${encodeURIComponent(token)}`])

      await user.type(passwordInput(), EXAMPLE_PASSWORD)
      await user.type(confirmInput(), "DifferentPass456!")

      const items = screen.getAllByRole("listitem")
      const matchLabel = tAuth("register.passwordChip.match")
      const matchItem = items.find((item) => item.textContent?.includes(matchLabel))
      expect(matchItem).toBeDefined()
      expect(matchItem?.textContent?.trim()).toBe(
        `${matchLabel} ${tAuth("register.passwordChip.unmet")}`
      )

      await user.clear(confirmInput())
      await user.type(confirmInput(), EXAMPLE_PASSWORD)

      expect(matchItem?.textContent?.trim()).toBe(
        `${matchLabel} ${tAuth("register.passwordChip.met")}`
      )
    } finally {
      cleanup()
      router?.history.destroy()
    }
  })
})
