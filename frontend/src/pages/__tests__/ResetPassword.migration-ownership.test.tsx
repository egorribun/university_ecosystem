import { randomUUID } from "node:crypto"
import { StrictMode } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { http, HttpResponse } from "msw"
import { afterEach, describe, expect, it, vi } from "vitest"

import i18n from "../../i18n/config"
import ResetPassword from "../ResetPassword"
import { server } from "@/tests/mocks/server"

const tAuth = (key: string) => i18n.t(`auth:${key}`)
const matchText = (text: string) => (content: string) => content.startsWith(text)
const typedValue = "Password123!"

type TestRouter = ReturnType<typeof createRouter>
type NavigateOptions = Parameters<TestRouter["navigate"]>[0]
type NavigateHandler = (
  options: NavigateOptions,
  realNavigate: TestRouter["navigate"]
) => Promise<void>
type HistoryListener = { released: boolean }

const passwordInput = () => screen.getByLabelText(matchText(tAuth("fields.password")))
const confirmInput = () => screen.getByLabelText(matchText(tAuth("fields.confirmPassword")))

function stubBreachLookup() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 200 }))
}

function recordResetPayloads() {
  const payloads: unknown[] = []
  server.use(
    http.post("*/password/reset", async ({ request }) => {
      payloads.push(await request.json())
      return HttpResponse.json({ ok: true })
    })
  )
  return payloads
}

async function fillAndSubmit() {
  const user = userEvent.setup()
  await user.type(passwordInput(), typedValue)
  await user.type(confirmInput(), typedValue)
  await user.click(screen.getByRole("button", { name: tAuth("reset.saveButton") }))
}

type Harness = {
  router: Pick<TestRouter, "history" | "state">
  /** History listeners registered by the page for its own migrations, oldest first. */
  ownListeners: HistoryListener[]
  navigateCalls: NavigateOptions[]
}

type RenderOptions = {
  initialEntries: string[]
  handlers?: NavigateHandler[]
  strict?: boolean
}

/**
 * Renders the reset page on `/reset`, `/reset-password/$token` and an unrelated
 * `/other/$token` route. `handlers` replace the first navigations the page
 * issues; later navigations reach the real router.
 */
async function renderReset({
  initialEntries,
  handlers = [],
  strict = false,
}: RenderOptions): Promise<Harness> {
  const rootRoute = createRootRoute({ component: Outlet })
  const previousRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/previous",
    component: () => <div>previous page</div>,
  })
  const queryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/reset",
    component: ResetPassword,
  })
  const pageRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/reset-password",
    component: ResetPassword,
  })
  const pathTokenRoute = createRoute({
    getParentRoute: () => pageRoute,
    path: "$token",
    component: ResetPassword,
  })
  const otherRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/other/$token",
    component: ResetPassword,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      previousRoute,
      queryRoute,
      pageRoute.addChildren([pathTokenRoute]),
      otherRoute,
    ]),
    history: createMemoryHistory({ initialEntries }),
  })
  await router.load()

  const ownListeners: HistoryListener[] = []
  const navigateCalls: NavigateOptions[] = []
  const subscribe = router.history.subscribe.bind(router.history)
  let latestListener: HistoryListener | null = null
  vi.spyOn(router.history, "subscribe").mockImplementation((listener) => {
    const record: HistoryListener = { released: false }
    latestListener = record
    const unsubscribe = subscribe(listener)
    return () => {
      record.released = true
      unsubscribe()
    }
  })
  const realNavigate = router.navigate.bind(router)
  const queue = [...handlers]
  vi.spyOn(router, "navigate").mockImplementation((options) => {
    navigateCalls.push(options)
    // The page subscribes to history immediately before it navigates.
    if (latestListener && !ownListeners.includes(latestListener)) ownListeners.push(latestListener)
    const handler = queue.shift()
    return handler ? handler(options, realNavigate) : realNavigate(options)
  })

  const tree = <RouterProvider router={router} />
  render(strict ? <StrictMode>{tree}</StrictMode> : tree)
  return { router, ownListeners, navigateCalls }
}

afterEach(() => {
  cleanup()
  server.resetHandlers()
  vi.restoreAllMocks()
})

describe("ResetPassword legacy migration ownership", () => {
  it("removes a legacy fragment even when its hash starts with a question mark", async () => {
    const token = `fragment-${randomUUID()}`
    const payloads = recordResetPayloads()
    stubBreachLookup()
    const { router } = await renderReset({
      initialEntries: [`/reset#?legacy-token=${token}&keep=1`],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(router.state.location.hash).toBe("keep=1"))
    expect(screen.queryByText(tAuth("reset.invalidLink"))).not.toBeInTheDocument()

    await fillAndSubmit()
    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    expect(payloads).toEqual([{ password: typedValue, token }])
  })

  it("does not read a token parameter from a route other than the reset-password path", async () => {
    const { router, navigateCalls } = await renderReset({
      initialEntries: [`/other/${randomUUID()}`],
    })

    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    expect(navigateCalls).toEqual([])
    expect(router.state.location.pathname.startsWith("/other/")).toBe(true)
  })

  it("migrates once and keeps the token for a later visit under StrictMode effect replay", async () => {
    const token = `strict-${randomUUID()}`
    const payloads = recordResetPayloads()
    stubBreachLookup()
    const { router, navigateCalls, ownListeners } = await renderReset({
      initialEntries: ["/previous", `/reset?token=${encodeURIComponent(token)}`],
      strict: true,
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    expect(screen.queryByText(tAuth("reset.invalidLink"))).not.toBeInTheDocument()
    expect(navigateCalls).toHaveLength(1)
    expect(ownListeners).toHaveLength(1)

    await act(async () => {
      router.history.push("/previous", {})
    })
    expect(await screen.findByText("previous page")).toBeInTheDocument()
    await act(async () => {
      router.history.back()
    })
    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(screen.queryByText(tAuth("reset.invalidLink"))).not.toBeInTheDocument()

    await fillAndSubmit()
    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    expect(payloads).toEqual([{ password: typedValue, token }])
  })

  it("stops listening to history once its replacement completes", async () => {
    const token = `done-${randomUUID()}`
    stubBreachLookup()
    const { router, ownListeners } = await renderReset({
      initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    expect(ownListeners).toHaveLength(1)
    await waitFor(() => expect(ownListeners[0]?.released).toBe(true))
  })

  it("stops listening to history when its replacement is rejected", async () => {
    const token = `rejected-${randomUUID()}`
    stubBreachLookup()
    const { ownListeners, navigateCalls } = await renderReset({
      initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
      handlers: [() => Promise.reject(new Error("replacement rejected"))],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(ownListeners).toHaveLength(1))
    await waitFor(() => expect(ownListeners[0]?.released).toBe(true))
    expect(navigateCalls).toHaveLength(1)
  })

  it("stops listening to history when the page unmounts during a pending replacement", async () => {
    const token = `unmount-${randomUUID()}`
    stubBreachLookup()
    const { ownListeners } = await renderReset({
      initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
      handlers: [() => new Promise<void>(() => {})],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(ownListeners).toHaveLength(1)
    expect(ownListeners[0]?.released).toBe(false)

    cleanup()
    await act(async () => {
      await Promise.resolve()
    })
    expect(ownListeners[0]?.released).toBe(true)
  })

  it.each(["resolves", "rejects"] as const)(
    "keeps a newer migration in charge when an older replacement %s while it is in flight",
    async (outcome) => {
      const olderToken = `older-${randomUUID()}`
      const newerToken = `newer-${randomUUID()}`
      const payloads = recordResetPayloads()
      stubBreachLookup()
      let settleOlder!: () => void
      const older = new Promise<void>((resolve, reject) => {
        settleOlder = () =>
          outcome === "resolves" ? resolve() : reject(new Error("older rejected"))
      })
      let openGate!: () => void
      const gate = new Promise<void>((resolve) => {
        openGate = resolve
      })
      const { router, ownListeners } = await renderReset({
        initialEntries: ["/previous", `/reset?token=${encodeURIComponent(olderToken)}`],
        handlers: [
          () => older,
          // The replacement itself happens now; only its completion waits for the gate.
          async (options, realNavigate) => {
            const replaced = realNavigate(options)
            await gate
            return replaced
          },
        ],
      })

      await screen.findByRole("button", { name: tAuth("reset.saveButton") })
      expect(ownListeners).toHaveLength(1)
      await act(async () => {
        router.history.push(`/reset?token=${encodeURIComponent(newerToken)}`, {})
      })
      await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
      await waitFor(() => expect(ownListeners).toHaveLength(2))
      // Starting the newer migration retires the older one's history listener.
      expect(ownListeners[0]?.released).toBe(true)

      await act(async () => {
        settleOlder()
        await older.catch(() => undefined)
      })
      await act(async () => {
        openGate()
        await gate
      })
      await waitFor(() => expect(ownListeners[1]?.released).toBe(true))

      await act(async () => {
        router.history.push("/previous", {})
      })
      expect(await screen.findByText("previous page")).toBeInTheDocument()
      await act(async () => {
        router.history.back()
      })
      await screen.findByRole("button", { name: tAuth("reset.saveButton") })
      expect(screen.queryByText(tAuth("reset.invalidLink"))).not.toBeInTheDocument()

      await fillAndSubmit()
      expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
      expect(payloads).toEqual([{ password: typedValue, token: newerToken }])
    }
  )

  it("stops listening to history when navigation to a clean address supersedes a pending replacement", async () => {
    const token = `superseded-${randomUUID()}`
    stubBreachLookup()
    const { router, ownListeners } = await renderReset({
      initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
      handlers: [() => new Promise<void>(() => {})],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    expect(ownListeners).toHaveLength(1)
    expect(ownListeners[0]?.released).toBe(false)

    await act(async () => {
      router.history.push("/reset", {})
    })
    await waitFor(() => expect(ownListeners[0]?.released).toBe(true))
  })

  it("stops listening to history as soon as it has observed its own replacement", async () => {
    const token = `observed-${randomUUID()}`
    const payloads = recordResetPayloads()
    stubBreachLookup()
    const { router, ownListeners, navigateCalls } = await renderReset({
      initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
      handlers: [() => new Promise<void>(() => {})],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    const updateState = navigateCalls[0]?.state as (
      previous: Record<string, unknown>
    ) => Record<string, unknown>
    expect(ownListeners[0]?.released).toBe(false)

    await act(async () => {
      router.history.replace("/reset", updateState({ ...router.history.location.state }))
    })
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    await waitFor(() => expect(ownListeners[0]?.released).toBe(true))
    expect(screen.queryByText(tAuth("reset.invalidLink"))).not.toBeInTheDocument()

    await fillAndSubmit()
    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()
    expect(payloads).toEqual([{ password: typedValue, token }])
  })

  it("stops listening to history when a replacement completes without leaving the address", async () => {
    const token = `unchanged-${randomUUID()}`
    stubBreachLookup()
    const { router, ownListeners } = await renderReset({
      initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
      handlers: [() => Promise.resolve()],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(ownListeners[0]?.released).toBe(true))
    expect(ownListeners).toHaveLength(1)
    expect(router.state.location.search).toHaveProperty("token", token)
  })

  it("gives every replacement its own non-empty migration marker", async () => {
    stubBreachLookup()
    const { router, navigateCalls } = await renderReset({
      initialEntries: [`/reset?token=${randomUUID()}`],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    await act(async () => {
      router.history.push(`/reset?token=${randomUUID()}`, {})
    })
    await waitFor(() => expect(navigateCalls).toHaveLength(2))
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))

    const markers = navigateCalls.map(
      (options) =>
        (options.state as (previous: Record<string, unknown>) => Record<string, unknown>)({})
          .__resetPasswordMigration
    )
    expect(markers).toHaveLength(2)
    for (const marker of markers) {
      expect(typeof marker).toBe("string")
      expect(marker).not.toBe("")
    }
    expect(markers[0]).not.toBe(markers[1])
  })

  it.each([0, 1])(
    "expires a captured token within the render when its deadline passed %s ms before the expiry effect",
    async (overshoot) => {
      const token = `clock-${randomUUID()}`
      const initialTime = Date.now()
      let currentTime = initialTime
      vi.spyOn(Date, "now").mockImplementation(() => currentTime)

      await renderReset({
        initialEntries: [`/reset?token=${encodeURIComponent(token)}`],
        handlers: [
          () => {
            // The token is captured; the clock reaches its deadline before React
            // commits the capture to the expiry effect.
            currentTime = initialTime + 45 * 60 * 1000 + overshoot
            return new Promise<void>(() => {})
          },
        ],
      })

      // No timer tick is awaited: an expiry that waits for one is not yet visible.
      expect(screen.getByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
    }
  )

  it("does not offer a migrated token again after a successful reset", async () => {
    const token = `consumed-${randomUUID()}`
    recordResetPayloads()
    stubBreachLookup()
    const { router } = await renderReset({
      initialEntries: ["/previous", `/reset?token=${encodeURIComponent(token)}`],
    })

    await screen.findByRole("button", { name: tAuth("reset.saveButton") })
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
    await fillAndSubmit()
    expect(await screen.findByText(tAuth("reset.successTitle"))).toBeInTheDocument()

    await act(async () => {
      router.history.push("/previous", {})
    })
    expect(await screen.findByText("previous page")).toBeInTheDocument()
    await act(async () => {
      router.history.back()
    })

    expect(await screen.findByText(tAuth("reset.invalidLink"))).toBeInTheDocument()
  })
})
