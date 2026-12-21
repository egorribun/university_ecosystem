import { createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { configureRouterViewTransitions } from "@/app/routerViewTransitions"
import { deferred } from "@/tests/helpers/testHarness"

type NativeUpdate = (() => Promise<void>) | { update: () => Promise<void>; types: string[] }

function installNativeViewTransitions() {
  const records: Array<{ ready: ReturnType<typeof deferred<void>> }> = []

  const start = vi.fn((options: NativeUpdate) => {
    const ready = deferred<void>()
    const updateDone = deferred<void>()
    const update = typeof options === "function" ? options : options.update

    void Promise.resolve()
      .then(update)
      .then(updateDone.resolve, (error: unknown) => {
        void ready.promise.catch(() => undefined)
        updateDone.reject(error)
        ready.reject(error)
      })

    records.push({ ready })

    return {
      ready: ready.promise,
      updateCallbackDone: updateDone.promise,
    }
  })

  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: start,
  })

  return { start, records }
}

/**
 * Runs the action while this test alone listens for unhandled promise rejections, then lets
 * pending rejection tracking settle. The runner's own listeners are put back afterwards.
 */
async function collectUnhandledRejections(action: () => Promise<void>): Promise<unknown[]> {
  const reasons: unknown[] = []
  const runnerListeners = process.listeners("unhandledRejection")
  process.removeAllListeners("unhandledRejection")
  const onUnhandled = (reason: unknown) => {
    reasons.push(reason)
  }
  process.on("unhandledRejection", onUnhandled)
  try {
    await action()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  } finally {
    process.off("unhandledRejection", onUnhandled)
    for (const listener of runnerListeners) process.on("unhandledRejection", listener)
  }
  return reasons
}

function createConfiguredRouter() {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    defaultViewTransition: true,
  })
  configureRouterViewTransitions(router)
  return router
}

describe("configureRouterViewTransitions", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    Reflect.deleteProperty(document, "startViewTransition")
  })

  it("checks the active-view-transition-type CSS selector before passing transition types", async () => {
    const { start, records } = installNativeViewTransitions()
    const supports = vi.fn((query: string) => query === "selector(:active-view-transition-type(a))")
    vi.stubGlobal("CSS", { supports })

    const router = createConfiguredRouter()
    router.shouldViewTransition = { types: ["backwards"] }
    const update = vi.fn(async () => undefined)

    await router.startViewTransition(update)

    expect(supports).toHaveBeenCalledWith("selector(:active-view-transition-type(a))")
    expect(start).toHaveBeenCalledWith({
      update: expect.any(Function),
      types: ["backwards"],
    })
    records[0]!.ready.resolve()
  })

  it("reports a readiness rejection that is not a cancellation, even when the update succeeds", async () => {
    const { records } = installNativeViewTransitions()
    const router = createConfiguredRouter()
    await router.startViewTransition(async () => undefined)

    const unhandled = await collectUnhandledRejections(async () => {
      records[0]!.ready.reject(undefined)
      await Promise.resolve()
    })

    expect(unhandled).toEqual([undefined])
  })

  it("settles quietly when the browser aborts the animation of a superseded navigation", async () => {
    const { records } = installNativeViewTransitions()
    const router = createConfiguredRouter()
    const updatePromise = router.startViewTransition(async () => undefined)

    const unhandled = await collectUnhandledRejections(async () => {
      records[0]!.ready.reject(new DOMException("Superseding navigation", "AbortError"))
      await updatePromise
    })

    expect(unhandled).toEqual([])
  })
})
