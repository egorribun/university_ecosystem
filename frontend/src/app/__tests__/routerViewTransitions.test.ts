import { createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { configureRouterViewTransitions } from "@/app/routerViewTransitions"

type Deferred = {
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

function deferred(): Deferred {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

type NativeUpdate = (() => Promise<void>) | { update: () => Promise<void>; types: string[] }

function installNativeViewTransitions() {
  const records: Array<{
    ready: Deferred
    getObservedReady: () => Promise<unknown>
  }> = []

  const start = vi.fn((options: NativeUpdate) => {
    const ready = deferred()
    const updateDone = deferred()
    const update = typeof options === "function" ? options : options.update
    let observed: Promise<unknown> | undefined
    const originalCatch = ready.promise.catch.bind(ready.promise)

    vi.spyOn(ready.promise, "catch").mockImplementation((onRejected) => {
      const next = originalCatch(onRejected)
      observed = next
      return next
    })

    void Promise.resolve()
      .then(update)
      .then(updateDone.resolve, (error: unknown) => {
        void originalCatch(() => undefined)
        updateDone.reject(error)
        ready.reject(error)
      })

    records.push({
      ready,
      getObservedReady: () => {
        if (!observed) {
          throw new Error("Expected view transition readiness promise to be observed")
        }
        return observed
      },
    })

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

  it("keeps an undefined readiness rejection observable when the update callback succeeds", async () => {
    const { records } = installNativeViewTransitions()
    const router = createConfiguredRouter()

    await router.startViewTransition(async () => undefined)

    const record = records[0]!
    const observed = record.getObservedReady()
    const rejected = expect(observed).rejects.toBeUndefined()
    record.ready.reject(undefined)
    await rejected
  })

  it("settles the observed readiness promise when the browser aborts the animation", async () => {
    const { records } = installNativeViewTransitions()
    const router = createConfiguredRouter()

    const updatePromise = router.startViewTransition(async () => undefined)
    const record = records[0]!
    const observed = record.getObservedReady()

    record.ready.reject(new DOMException("Superseding navigation", "AbortError"))

    await expect(observed).resolves.toBeUndefined()
    await updatePromise
  })
})
