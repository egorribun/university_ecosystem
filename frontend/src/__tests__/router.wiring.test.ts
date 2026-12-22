import { afterEach, describe, expect, it, vi } from "vitest"

const wiring = vi.hoisted(() => ({ transitions: vi.fn(), scroll: vi.fn() }))

vi.mock("../app/routerViewTransitions", () => ({
  configureRouterViewTransitions: wiring.transitions,
}))
vi.mock("../app/routerScrollRestoration", () => ({
  preserveScrollAcrossPendingNavigations: wiring.scroll,
}))

import { getRouter } from "../router"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe("router wiring", () => {
  it("hands every new router to the view-transition and scroll-preservation setup", () => {
    const first = getRouter()
    const second = getRouter()

    expect(first).not.toBe(second)
    expect(wiring.transitions.mock.calls.map(([router]) => router)).toEqual([first, second])
    expect(wiring.scroll.mock.calls.map(([router]) => router)).toEqual([first, second])
  })

  it("animates navigations by default", () => {
    expect(getRouter().options.defaultViewTransition).toBe(true)
  })

  it("keeps view transitions out of the Lighthouse measurement", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    vi.resetModules()
    const { getRouter: getMeasuredRouter } = await import("../router")

    expect(getMeasuredRouter().options.defaultViewTransition).toBe(false)
  })

  it("animates navigations when the Lighthouse switch is set to anything but true", async () => {
    vi.stubEnv("VITE_LHCI", "false")
    vi.resetModules()
    const { getRouter: getRegularRouter } = await import("../router")

    expect(getRegularRouter().options.defaultViewTransition).toBe(true)
  })

  it("can be loaded where there is no window, as on the server", async () => {
    vi.stubGlobal("window", undefined)
    vi.resetModules()

    await expect(import("../router")).resolves.toHaveProperty("getRouter")
  })
})
