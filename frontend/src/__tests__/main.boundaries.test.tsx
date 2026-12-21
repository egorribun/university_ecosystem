import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  createRoot: vi.fn(),
  render: vi.fn(),
  hydrateRoot: vi.fn(),
  initGlobalErrorHandlers: vi.fn(),
  ensureTrustedTypesPolicies: vi.fn(),
  logError: vi.fn(),
  initObservability: vi.fn(),
  initWebVitals: vi.fn(),
  reportBootstrapTTI: vi.fn(),
  registerServiceWorker: vi.fn(),
  syncPushForConfirmedIdentity: vi.fn(),
}))

vi.mock("react-dom/client", () => ({
  createRoot: mocks.createRoot,
  hydrateRoot: mocks.hydrateRoot,
}))
vi.mock("../App", () => ({ default: () => null }))
vi.mock("@/components/feedback/ErrorBoundary", () => ({
  ErrorBoundary: ({ children }: { children: ReactNode }) => children,
}))
vi.mock("../app/globalErrorHandlers", () => ({
  initGlobalErrorHandlers: mocks.initGlobalErrorHandlers,
}))
vi.mock("../utils/trustedTypes", () => ({
  ensureTrustedTypesPolicies: mocks.ensureTrustedTypesPolicies,
}))
vi.mock("../app/logger", () => ({ logError: mocks.logError }))
vi.mock("../app/observability", () => ({ initObservability: mocks.initObservability }))
vi.mock("../app/webVitals", () => ({
  initWebVitals: mocks.initWebVitals,
  reportBootstrapTTI: mocks.reportBootstrapTTI,
}))
vi.mock("../push/register-sw", () => ({
  registerServiceWorker: mocks.registerServiceWorker,
}))
vi.mock("../push/subscribe", () => ({
  syncPushForConfirmedIdentity: mocks.syncPushForConfirmedIdentity,
}))

let loadListeners: Array<{ listener: EventListenerOrEventListenerObject }> = []

const setReadyState = (readyState: DocumentReadyState) => {
  Object.defineProperty(document, "readyState", {
    configurable: true,
    value: readyState,
  })
}

const importMain = async () => {
  await import("../main")
}

/** Lets every pending microtask and dynamic import of the bootstrap chain run. */
const settleBootstrap = async () => {
  await vi.dynamicImportSettled()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const dispatchLoad = () => window.dispatchEvent(new Event("load"))

beforeEach(() => {
  vi.resetModules()
  vi.unstubAllEnvs()
  Object.values(mocks).forEach((mock) => mock.mockReset())
  vi.useRealTimers()
  delete window.__APP_HYDRATED
  loadListeners = []
  const addWindowListener = window.addEventListener.bind(window)
  vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
    if (String(type) === "load") loadListeners.push({ listener })
    addWindowListener(type, listener, options)
  })

  document.documentElement.innerHTML =
    '<head></head><body><div id="lhci-marker">audit</div><div id="root"></div></body>'
  setReadyState("complete")
  Reflect.deleteProperty(navigator, "serviceWorker")

  // Telemetry waits for an idle slot that never comes; this file is about bootstrap timing.
  Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: () => 1 })
  mocks.initWebVitals.mockReturnValue(false)
  mocks.registerServiceWorker.mockResolvedValue({ scope: "/" })
  mocks.syncPushForConfirmedIdentity.mockResolvedValue(null)
  mocks.createRoot.mockReturnValue({ render: mocks.render })
})

afterEach(async () => {
  try {
    await vi.dynamicImportSettled()
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    for (const { listener } of loadListeners) window.removeEventListener("load", listener)
    loadListeners = []
    Reflect.deleteProperty(window, "requestIdleCallback")
    delete window.__APP_HYDRATED
    vi.restoreAllMocks()
  }
})

describe("Lighthouse audit hydration timing", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_LHCI", "true")
    setReadyState("loading")
  })

  it("holds hydration back until the document has loaded", async () => {
    vi.useFakeTimers()

    await importMain()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.hydrateRoot).not.toHaveBeenCalled()

    dispatchLoad()
    expect(mocks.hydrateRoot).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(0)

    expect(mocks.hydrateRoot).toHaveBeenCalledExactlyOnceWith(document, expect.anything())
  })

  it("hydrates once however many load events the window sees", async () => {
    vi.useFakeTimers()

    await importMain()
    dispatchLoad()
    await vi.advanceTimersByTimeAsync(0)
    dispatchLoad()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(mocks.hydrateRoot).toHaveBeenCalledOnce()
  })

  it("yields one task after an already-loaded document before hydrating", async () => {
    vi.useFakeTimers()
    setReadyState("complete")

    await importMain()
    expect(mocks.hydrateRoot).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(0)

    expect(mocks.hydrateRoot).toHaveBeenCalledOnce()
    expect(loadListeners).toHaveLength(0)
  })
})

describe("audit marker handling", () => {
  it("hides the audit marker only in the Lighthouse build", async () => {
    await importMain()

    expect(document.getElementById("lhci-marker")).not.toHaveStyle({ display: "none" })
  })
})

describe("service-worker bootstrap timing", () => {
  beforeEach(() => {
    vi.stubEnv("PROD", true)
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} })
    setReadyState("loading")
  })

  it("waits for the window load event before registering the worker", async () => {
    await importMain()
    await settleBootstrap()
    expect(mocks.registerServiceWorker).not.toHaveBeenCalled()

    dispatchLoad()

    await vi.waitFor(() => expect(mocks.registerServiceWorker).toHaveBeenCalledWith("/sw.js"))
  })

  it("registers the worker once however many load events the window sees", async () => {
    await importMain()
    dispatchLoad()
    await vi.waitFor(() => expect(mocks.registerServiceWorker).toHaveBeenCalledOnce())
    await settleBootstrap()

    dispatchLoad()
    await settleBootstrap()

    expect(mocks.registerServiceWorker).toHaveBeenCalledOnce()
    expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledOnce()
  })
})
