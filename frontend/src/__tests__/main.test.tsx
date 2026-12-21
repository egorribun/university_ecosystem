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
  recoverPushConsentFromBrowser: vi.fn(),
  ensurePushSubscription: vi.fn(),
}))

let listenerRemovers: Array<() => void> = []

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
  recoverPushConsentFromBrowser: mocks.recoverPushConsentFromBrowser,
  ensurePushSubscription: mocks.ensurePushSubscription,
}))

const setReadyState = (readyState: DocumentReadyState) => {
  Object.defineProperty(document, "readyState", {
    configurable: true,
    value: readyState,
  })
}

const setServiceWorkerSupport = (supported: boolean) => {
  if (supported) {
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {},
    })
  } else {
    Reflect.deleteProperty(navigator, "serviceWorker")
  }
}

const runIdleImmediately = () => {
  Object.defineProperty(window, "requestIdleCallback", {
    configurable: true,
    value: (callback: IdleRequestCallback) => {
      callback({ didTimeout: false, timeRemaining: () => 5 } as IdleDeadline)
      return 1
    },
  })
}

const importMain = async () => {
  await import("../main")
}

beforeEach(() => {
  vi.resetModules()
  vi.unstubAllEnvs()
  Object.values(mocks).forEach((mock) => mock.mockReset())
  vi.useRealTimers()
  delete window.__APP_HYDRATED
  listenerRemovers = []

  const addWindowListener = window.addEventListener.bind(window)
  vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
    const eventType = String(type)
    if (eventType === "load" || eventType === "ue:app-hydrated") {
      listenerRemovers.push(() => {
        window.removeEventListener(type, listener, options)
      })
    }
    addWindowListener(type, listener, options)
  })

  document.head.replaceChildren()
  const lhciMarker = document.createElement("div")
  lhciMarker.id = "lhci-marker"
  lhciMarker.textContent = "audit"
  const rootElement = document.createElement("div")
  rootElement.id = "root"
  document.body.replaceChildren(lhciMarker, rootElement)
  setReadyState("complete")
  setServiceWorkerSupport(false)
  runIdleImmediately()

  mocks.initWebVitals.mockReturnValue(true)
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
    for (const removeListener of listenerRemovers) removeListener()
    listenerRemovers = []
    delete window.__APP_HYDRATED
    vi.restoreAllMocks()
  }
})

describe("browser entrypoint lifecycle guards", () => {
  it("hydrates an LHCI shell only once after the window load event", async () => {
    vi.useFakeTimers()
    vi.stubEnv("PROD", false)
    vi.stubEnv("VITE_LHCI", "true")
    setReadyState("loading")

    await importMain()
    await vi.runAllTimersAsync()
    expect(mocks.hydrateRoot).not.toHaveBeenCalled()

    window.dispatchEvent(new Event("load"))
    await vi.runAllTimersAsync()
    expect(mocks.hydrateRoot).toHaveBeenCalledOnce()

    window.dispatchEvent(new Event("load"))
    await vi.runAllTimersAsync()
    expect(mocks.hydrateRoot).toHaveBeenCalledOnce()
  })

  it("keeps the LHCI marker visible during normal bootstrap", async () => {
    vi.stubEnv("PROD", false)

    await importMain()

    expect(document.getElementById("lhci-marker")).toBeVisible()
  })

  it("registers the service worker only once after load when the document is loading", async () => {
    vi.stubEnv("PROD", true)
    setServiceWorkerSupport(true)
    setReadyState("loading")

    await importMain()
    await vi.dynamicImportSettled()
    expect(mocks.registerServiceWorker).not.toHaveBeenCalled()

    window.dispatchEvent(new Event("load"))
    await vi.waitFor(() => expect(mocks.registerServiceWorker).toHaveBeenCalledOnce())

    window.dispatchEvent(new Event("load"))
    await vi.dynamicImportSettled()
    expect(mocks.registerServiceWorker).toHaveBeenCalledOnce()
  })
})
