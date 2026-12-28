import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerServiceWorker } from "../register-sw"
import {
  PWA_REFRESH_EVENT,
  SERVICE_WORKER_BOOTSTRAP_EVENT,
  type ServiceWorkerBootstrapEventDetail,
} from "@/app/pwaEvents"
import {
  OFFLINE_DEAD_LETTER_MESSAGE_TYPE,
  SERVICE_WORKER_MESSAGE_TYPES,
} from "@/constants/serviceWorkerMessages"
import * as webVitals from "@/app/webVitals"
import * as sessionEpoch from "@/stores/sessionEpoch"
import { REQUEST_OFFLINE_REPLAY_CREDENTIALS } from "@/sw/replayCredentials"
import { withExpectedConsole } from "@/tests/strictConsole"

// The container carries controller-change, replay-credential and dead-letter listeners.
const listenersOfType = (container: any, type: string) =>
  container.addEventListener.mock.calls.filter(([eventType]: unknown[]) => eventType === type)
const controllerChangeListeners = (container: any) => listenersOfType(container, "controllerchange")
const messageListeners = (container: any) => listenersOfType(container, "message")

/** Verify both real message handlers, not merely a larger listener count. */
function expectSingleReplayMessageHandlers(container: {
  controller: unknown
  addEventListener: ReturnType<typeof vi.fn>
}): void {
  const listeners = messageListeners(container).map(([, listener]: unknown[]) => {
    expect(listener).toEqual(expect.any(Function))
    return listener as (event: MessageEvent) => void
  })
  expect(listeners).toHaveLength(2)
  expect(new Set(listeners).size).toBe(2)

  const originalController = container.controller
  const controller = originalController ?? { postMessage: vi.fn() }
  const reply = vi.fn()
  const session = vi.spyOn(sessionEpoch, "isCurrentBrowserSession").mockReturnValue(false)
  const report = vi.spyOn(webVitals, "reportOfflineDeadLetter").mockReturnValue(false)
  container.controller = controller
  try {
    for (const listener of listeners) {
      listener({
        data: { type: REQUEST_OFFLINE_REPLAY_CREDENTIALS },
        source: controller,
        ports: [{ postMessage: reply }],
      } as unknown as MessageEvent)
      listener({
        data: {
          type: OFFLINE_DEAD_LETTER_MESSAGE_TYPE,
          store: "pending-mutations",
          reason: "status-403",
        },
        source: controller,
        ports: [],
      } as unknown as MessageEvent)
    }
    expect(reply).toHaveBeenCalledExactlyOnceWith(null)
    expect(report).toHaveBeenCalledExactlyOnceWith({
      store: "pending-mutations",
      reason: "status-403",
    })
  } finally {
    container.controller = originalController
    session.mockRestore()
    report.mockRestore()
  }
}

describe("registerServiceWorker", () => {
  let addEventListenerSpy: any
  let documentAddEventListenerSpy: any
  let dispatchEventSpy: any
  let originalLocation: any

  beforeEach(() => {
    addEventListenerSpy = vi.spyOn(window, "addEventListener")
    documentAddEventListenerSpy = vi.spyOn(document, "addEventListener")
    dispatchEventSpy = vi.spyOn(window, "dispatchEvent")

    originalLocation = window.location
    const mockLocation = Object.create(originalLocation)
    Object.defineProperty(mockLocation, "reload", {
      value: vi.fn(),
      writable: true,
      configurable: true,
      enumerable: true,
    })
    Object.defineProperty(window, "location", {
      value: mockLocation,
      writable: true,
      configurable: true,
    })

    vi.clearAllMocks()
  })

  afterEach(() => {
    if (addEventListenerSpy && typeof addEventListenerSpy.mockRestore === "function") {
      addEventListenerSpy.mockRestore()
    }
    if (
      documentAddEventListenerSpy &&
      typeof documentAddEventListenerSpy.mockRestore === "function"
    ) {
      documentAddEventListenerSpy.mockRestore()
    }
    if (dispatchEventSpy && typeof dispatchEventSpy.mockRestore === "function") {
      dispatchEventSpy.mockRestore()
    }
    Object.defineProperty(window, "location", {
      value: originalLocation,
      writable: true,
      configurable: true,
    })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    if (typeof window !== "undefined") {
      window.name = ""
    }
  })

  it("returns null and reports unsupported when serviceWorker is not available", async () => {
    vi.stubGlobal("navigator", {})
    let bootstrapStatus: ServiceWorkerBootstrapEventDetail["status"] | undefined
    window.addEventListener(
      SERVICE_WORKER_BOOTSTRAP_EVENT,
      (event) => {
        bootstrapStatus = (event as CustomEvent<ServiceWorkerBootstrapEventDetail>).detail.status
      },
      { once: true }
    )
    const reg = await registerServiceWorker()
    expect(reg).toBeNull()
    expect(bootstrapStatus).toBe("unsupported")
  })

  it("registers service worker successfully and sets up listeners", async () => {
    const mockController = {
      postMessage: vi.fn(),
    }
    const mockActive = {
      postMessage: vi.fn(),
    }
    const mockWaiting = {
      state: "installing",
      postMessage: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    const mockInstalling = {
      state: "installing",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }

    const mockRegistration: any = {
      active: mockActive,
      waiting: null,
      installing: mockInstalling,
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }

    const swListeners: Record<string, any> = {}
    const mockServiceWorkerContainer = {
      controller: mockController,
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }

    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    let bootstrapDetail: ServiceWorkerBootstrapEventDetail | undefined
    let queueListenersReadyAtSignal = false
    window.addEventListener(
      SERVICE_WORKER_BOOTSTRAP_EVENT,
      (event) => {
        bootstrapDetail = (event as CustomEvent<ServiceWorkerBootstrapEventDetail>).detail
        queueListenersReadyAtSignal =
          addEventListenerSpy.mock.calls.some((call: unknown[]) => call[0] === "online") &&
          documentAddEventListenerSpy.mock.calls.some(
            (call: unknown[]) => call[0] === "visibilitychange"
          )
      },
      { once: true }
    )
    const reg = await registerServiceWorker("/custom-sw.js")
    expect(reg).toBe(mockRegistration)
    expect(bootstrapDetail).toEqual({ status: "ready" })
    expect(queueListenersReadyAtSignal).toBe(true)
    expect(mockServiceWorkerContainer.register).toHaveBeenCalledWith("/custom-sw.js", {
      scope: "/",
      updateViaCache: "none",
    })

    // Verify queue processing requested on controller
    expect(mockController.postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE,
    })

    // Verify online event setup
    expect(window.addEventListener).toHaveBeenCalledWith("online", expect.any(Function))

    // Trigger online event listener
    const onlineHandler = (window.addEventListener as any).mock.calls.find(
      (c: any) => c[0] === "online"
    )[1]
    mockController.postMessage.mockClear()
    onlineHandler()
    expect(mockController.postMessage).toHaveBeenCalledTimes(1)

    const visibilityHandler = documentAddEventListenerSpy.mock.calls.find(
      (call: any[]) => call[0] === "visibilitychange"
    )?.[1]
    expect(visibilityHandler).toEqual(expect.any(Function))
    mockController.postMessage.mockClear()
    visibilityHandler()
    expect(mockController.postMessage).toHaveBeenCalledTimes(1)
    const visibilitySpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    visibilityHandler()
    expect(mockController.postMessage).toHaveBeenCalledTimes(1)
    visibilitySpy.mockRestore()

    // Trigger update found listener setup check
    expect(mockRegistration.addEventListener).toHaveBeenCalledWith(
      "updatefound",
      expect.any(Function)
    )
    const updateFoundHandler = mockRegistration.addEventListener.mock.calls[0][1]

    // Browsers may emit updatefound before exposing an installing worker.
    mockRegistration.installing = null
    updateFoundHandler()

    // Simulate updatefound with a new installing sw
    let stateChangeHandler: any = null
    const installingSw = mockWaiting
    installingSw.addEventListener = vi.fn().mockImplementation((event, cb) => {
      if (event === "statechange") stateChangeHandler = cb
    })
    mockRegistration.installing = installingSw
    updateFoundHandler()

    expect(installingSw.addEventListener).toHaveBeenCalledWith("statechange", expect.any(Function))

    // Ignore intermediate states until the worker is fully installed.
    stateChangeHandler()
    expect(installingSw.removeEventListener).not.toHaveBeenCalled()

    // Simulate installing SW state transitioning to "installed". The same
    // worker object becomes the registration's waiting worker.
    installingSw.state = "installed"
    mockRegistration.waiting = installingSw
    stateChangeHandler()
    expect(installingSw.removeEventListener).toHaveBeenCalledExactlyOnceWith(
      "statechange",
      stateChangeHandler
    )

    // Verifies window.dispatchEvent was called with update details
    expect(window.dispatchEvent).toHaveBeenCalledWith(expect.any(CustomEvent))
    const customEventCall = (window.dispatchEvent as any).mock.calls.find(
      (c: any) => c[0].type === PWA_REFRESH_EVENT
    )[0]
    expect(customEventCall.detail).toBeDefined()

    // Test calling the update detail callback triggers postMessage to waiting sw
    await customEventCall.detail.update()
    expect(mockWaiting.postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING,
    })
    mockRegistration.waiting = null
    await customEventCall.detail.update()
    expect(mockWaiting.postMessage).toHaveBeenCalledTimes(1)

    // A choice in this tab authorizes only the prompted worker's activation.
    expect(swListeners["controllerchange"]).toBeDefined()
    expect(window.location.reload).not.toHaveBeenCalled()
    mockServiceWorkerContainer.controller = mockWaiting
    swListeners["controllerchange"]()
    expect(window.location.reload).toHaveBeenCalledTimes(1)
    swListeners["controllerchange"]()
    expect(window.location.reload).toHaveBeenCalledTimes(1)
  })

  it("retries registration after an initialization failure", async () => {
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const swListeners: Record<string, any> = {}
    const mockServiceWorkerContainer = {
      controller: null,
      ready: Promise.resolve(mockRegistration),
      register: vi
        .fn()
        .mockRejectedValueOnce(new Error("Network Error"))
        .mockResolvedValueOnce(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    let failedAttempt!: Promise<ServiceWorkerRegistration | null>
    const firstResult = await withExpectedConsole(
      "error",
      "Service worker registration failed",
      () => {
        failedAttempt = registerServiceWorker("/retry-sw.js")
        return failedAttempt
      }
    )
    expect(firstResult).toBeNull()

    const retryAttempt = registerServiceWorker("/retry-sw.js")
    expect(retryAttempt).not.toBe(failedAttempt)
    await expect(retryAttempt).resolves.toBe(mockRegistration)
    expect(mockServiceWorkerContainer.register).toHaveBeenCalledTimes(2)
    expect(controllerChangeListeners(mockServiceWorkerContainer)).toHaveLength(1)
    expectSingleReplayMessageHandlers(mockServiceWorkerContainer)
    expect(mockRegistration.addEventListener).toHaveBeenCalledOnce()
    expect(swListeners["controllerchange"]).toEqual(expect.any(Function))
  })

  it("keeps other path tasks cached when one registration path fails", async () => {
    const defaultRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: null,
      addEventListener: vi.fn(),
    }
    const retriedCustomRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: null,
      addEventListener: vi.fn(),
    }
    const swListeners: Record<string, any> = {}
    const mockServiceWorkerContainer = {
      controller: null,
      ready: Promise.resolve(defaultRegistration),
      register: vi
        .fn()
        .mockRejectedValueOnce(new Error("Network Error"))
        .mockResolvedValueOnce(defaultRegistration)
        .mockResolvedValueOnce(retriedCustomRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    let failedCustomPathTask!: Promise<ServiceWorkerRegistration | null>
    let defaultPathTask!: Promise<ServiceWorkerRegistration | null>
    const failureResult = await withExpectedConsole(
      "error",
      "Service worker registration failed",
      () => {
        failedCustomPathTask = registerServiceWorker("/custom-sw.js")
        defaultPathTask = registerServiceWorker()
        return failedCustomPathTask
      }
    )
    expect(failureResult).toBeNull()
    expect(failedCustomPathTask).not.toBe(defaultPathTask)
    await expect(defaultPathTask).resolves.toBe(defaultRegistration)

    const retainedDefaultPathTask = registerServiceWorker()
    expect(retainedDefaultPathTask).toBe(defaultPathTask)
    await expect(retainedDefaultPathTask).resolves.toBe(defaultRegistration)
    expect(mockServiceWorkerContainer.register).toHaveBeenCalledTimes(2)
    expect(controllerChangeListeners(mockServiceWorkerContainer)).toHaveLength(1)
    expectSingleReplayMessageHandlers(mockServiceWorkerContainer)
    expect(defaultRegistration.addEventListener).toHaveBeenCalledOnce()

    const retriedCustomPathTask = registerServiceWorker("/custom-sw.js")
    expect(retriedCustomPathTask).not.toBe(failedCustomPathTask)
    await expect(retriedCustomPathTask).resolves.toBe(retriedCustomRegistration)
    expect(mockServiceWorkerContainer.register).toHaveBeenCalledTimes(3)
    expect(mockServiceWorkerContainer.register).toHaveBeenNthCalledWith(1, "/custom-sw.js", {
      scope: "/",
      updateViaCache: "none",
    })
    expect(mockServiceWorkerContainer.register).toHaveBeenNthCalledWith(2, "/sw.js", {
      scope: "/",
      updateViaCache: "none",
    })
    expect(mockServiceWorkerContainer.register).toHaveBeenNthCalledWith(3, "/custom-sw.js", {
      scope: "/",
      updateViaCache: "none",
    })
    expect(controllerChangeListeners(mockServiceWorkerContainer)).toHaveLength(2)
    expectSingleReplayMessageHandlers(mockServiceWorkerContainer)
    expect(defaultRegistration.addEventListener).toHaveBeenCalledOnce()
    expect(retriedCustomRegistration.addEventListener).toHaveBeenCalledOnce()
  })

  it("registers the default path separately from an in-flight custom path", async () => {
    const customRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: null,
      addEventListener: vi.fn(),
    }
    const defaultRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: null,
      addEventListener: vi.fn(),
    }
    const mockServiceWorkerContainer = {
      controller: null,
      ready: Promise.resolve(customRegistration),
      register: vi
        .fn()
        .mockResolvedValueOnce(customRegistration)
        .mockResolvedValueOnce(defaultRegistration),
      addEventListener: vi.fn(),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    const customPathTask = registerServiceWorker("/custom-sw.js")
    const duplicateCustomPathTask = registerServiceWorker("/custom-sw.js")
    const defaultPathTask = registerServiceWorker()

    expect(duplicateCustomPathTask).toBe(customPathTask)
    expect(defaultPathTask).not.toBe(customPathTask)
    await expect(customPathTask).resolves.toBe(customRegistration)
    await expect(defaultPathTask).resolves.toBe(defaultRegistration)
    expect(mockServiceWorkerContainer.register).toHaveBeenCalledTimes(2)
    expect(mockServiceWorkerContainer.register).toHaveBeenNthCalledWith(1, "/custom-sw.js", {
      scope: "/",
      updateViaCache: "none",
    })
    expect(mockServiceWorkerContainer.register).toHaveBeenNthCalledWith(2, "/sw.js", {
      scope: "/",
      updateViaCache: "none",
    })
  })

  it("shares service-worker setup across duplicate registration calls in one document", async () => {
    const controller = { postMessage: vi.fn() }
    const waitingWorker = {
      state: "installed",
      postMessage: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: waitingWorker,
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const swListeners: Record<string, any> = {}
    const mockServiceWorkerContainer = {
      controller,
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    const firstCall = registerServiceWorker("/custom-sw.js")
    const secondCall = registerServiceWorker("/custom-sw.js")
    expect(secondCall).toBe(firstCall)
    await expect(Promise.all([firstCall, secondCall])).resolves.toEqual([
      mockRegistration,
      mockRegistration,
    ])
    expect(mockServiceWorkerContainer.register).toHaveBeenCalledOnce()
    expect(mockRegistration.addEventListener).toHaveBeenCalledOnce()
    expect(controllerChangeListeners(mockServiceWorkerContainer)).toHaveLength(1)
    expectSingleReplayMessageHandlers(mockServiceWorkerContainer)

    const updateEvent = dispatchEventSpy.mock.calls
      .map((call: unknown[]) => call[0] as Event)
      .find((event: Event) => event.type === PWA_REFRESH_EVENT) as
      CustomEvent<{ update: () => Promise<void> }> | undefined
    expect(updateEvent).toBeInstanceOf(CustomEvent)

    // Deliver the same transition more than once after both callers shared setup.
    mockRegistration.waiting = null
    mockServiceWorkerContainer.controller = waitingWorker
    swListeners["controllerchange"]()
    await updateEvent!.detail.update()
    swListeners["controllerchange"]()
    await updateEvent!.detail.update()
    expect(window.location.reload).toHaveBeenCalledOnce()
  })

  it("handles online status when controller is absent but active SW exists", async () => {
    const mockActive = {
      postMessage: vi.fn(),
    }
    const mockRegistration: any = {
      active: mockActive,
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const mockServiceWorkerContainer = {
      controller: null,
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn(),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    await registerServiceWorker()
    expect(mockActive.postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE,
    })
  })

  it("tolerates a controller that cannot receive queue messages", async () => {
    const mockRegistration: any = {
      active: null,
      addEventListener: vi.fn(),
    }
    const mockServiceWorkerContainer = {
      controller: {},
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn(),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    await expect(registerServiceWorker()).resolves.toBe(mockRegistration)
  })

  it.each([null, {}])(
    "waits safely when no controller or message-capable active worker exists (%s)",
    async (active) => {
      const registration = { active, addEventListener: vi.fn() }
      vi.stubGlobal("navigator", {
        serviceWorker: {
          controller: null,
          ready: Promise.resolve(registration),
          register: vi.fn().mockResolvedValue(registration),
          addEventListener: vi.fn(),
        },
        onLine: true,
      })
      await expect(registerServiceWorker()).resolves.toBe(registration)
    }
  )

  it("does not request queue processing when offline", async () => {
    const mockActive = {
      postMessage: vi.fn(),
    }
    const mockRegistration: any = {
      active: mockActive,
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const mockServiceWorkerContainer = {
      controller: null,
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn(),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: false,
    })

    await registerServiceWorker()
    expect(mockActive.postMessage).not.toHaveBeenCalled()
  })

  it("swallows background-sync registration failures", async () => {
    const registerSync = vi.fn().mockRejectedValue(new Error("sync unavailable"))
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      sync: { register: registerSync },
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const mockServiceWorkerContainer = {
      controller: null,
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn(),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    await registerServiceWorker()

    const onlineHandler = addEventListenerSpy.mock.calls.find(
      (call: unknown[]) => call[0] === "online"
    )?.[1] as (() => Promise<void>) | undefined
    expect(onlineHandler).toEqual(expect.any(Function))
    await onlineHandler?.()
    expect(registerSync).toHaveBeenCalledWith("sync-offline-mutations")
  })

  it("does not reload a tab that did not accept the update, regardless of window.name", async () => {
    const swListeners: Record<string, any> = {}
    const mockRegistration: any = {
      ready: Promise.resolve(),
    }
    const mockServiceWorkerContainer = {
      controller: { postMessage: vi.fn() },
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
    })

    window.name = "__mock_api_initialized__"
    await registerServiceWorker()

    mockServiceWorkerContainer.controller = { postMessage: vi.fn() }
    swListeners["controllerchange"]()
    expect(window.location.reload).not.toHaveBeenCalled()
  })

  it("ignores the first controller claim and waits for local update approval", async () => {
    const swListeners: Record<string, any> = {}
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      ready: Promise.resolve(),
    }
    const mockServiceWorkerContainer = {
      controller: null as ServiceWorker | null,
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    await registerServiceWorker()
    mockServiceWorkerContainer.controller = { postMessage: vi.fn() } as unknown as ServiceWorker
    swListeners["controllerchange"]()

    expect(window.location.reload).not.toHaveBeenCalled()

    mockServiceWorkerContainer.controller = { postMessage: vi.fn() } as unknown as ServiceWorker
    swListeners["controllerchange"]()

    expect(window.location.reload).not.toHaveBeenCalled()
  })

  it("keeps an already-open tab until it accepts after another tab activates the update", async () => {
    const waitingWorker = { postMessage: vi.fn() }
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: waitingWorker,
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const swListeners: Record<string, any> = {}
    const mockServiceWorkerContainer = {
      controller: { postMessage: vi.fn() },
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    await registerServiceWorker()
    const updateEvent = dispatchEventSpy.mock.calls.find(
      (call: unknown[]) => (call[0] as Event).type === PWA_REFRESH_EVENT
    )?.[0] as CustomEvent<{ update: () => Promise<void> }> | undefined
    expect(updateEvent).toBeInstanceOf(CustomEvent)

    // The worker was activated by another tab. This tab stays on its current
    // document until its own visible update action is chosen.
    mockRegistration.waiting = null
    mockServiceWorkerContainer.controller = waitingWorker
    swListeners["controllerchange"]()
    expect(window.location.reload).not.toHaveBeenCalled()

    await updateEvent!.detail.update()
    expect(window.location.reload).toHaveBeenCalledOnce()
    await updateEvent!.detail.update()
    expect(window.location.reload).toHaveBeenCalledOnce()
  })

  it("waits for a queued controllerchange after this tab accepts the activating worker", async () => {
    const waitingWorker = { state: "installed", postMessage: vi.fn() }
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: waitingWorker,
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const swListeners: Record<string, any> = {}
    const mockServiceWorkerContainer = {
      controller: { postMessage: vi.fn() },
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    await registerServiceWorker()
    const updateEvent = dispatchEventSpy.mock.calls.find(
      (call: unknown[]) => (call[0] as Event).type === PWA_REFRESH_EVENT
    )?.[0] as CustomEvent<{ update: () => Promise<void> }> | undefined
    expect(updateEvent).toBeInstanceOf(CustomEvent)

    // Activation has started and cleared waiting, but this tab's queued event
    // has not run yet. Its click records consent without reloading prematurely.
    waitingWorker.state = "activating"
    mockRegistration.waiting = null
    mockServiceWorkerContainer.controller = waitingWorker
    await updateEvent!.detail.update()
    expect(waitingWorker.postMessage).not.toHaveBeenCalled()
    expect(window.location.reload).not.toHaveBeenCalled()

    swListeners["controllerchange"]()
    expect(window.location.reload).toHaveBeenCalledOnce()
    swListeners["controllerchange"]()
    await updateEvent!.detail.update()
    expect(window.location.reload).toHaveBeenCalledOnce()
  })

  it("does not let a stale prompt reload controls the page", async () => {
    const firstWaitingWorker = { postMessage: vi.fn() }
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      waiting: firstWaitingWorker,
      addEventListener: vi.fn(),
      ready: Promise.resolve(),
    }
    const swListeners: Record<string, any> = {}
    const mockServiceWorkerContainer = {
      controller: { postMessage: vi.fn() },
      ready: Promise.resolve(mockRegistration),
      register: vi.fn().mockResolvedValue(mockRegistration),
      addEventListener: vi.fn().mockImplementation((event, listener) => {
        swListeners[event] = listener
      }),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    await registerServiceWorker()
    const updateEvents = () =>
      dispatchEventSpy.mock.calls
        .map((call: unknown[]) => call[0] as Event)
        .filter((event: Event) => event.type === PWA_REFRESH_EVENT) as Array<
        CustomEvent<{ update: () => Promise<void> }>
      >
    const firstUpdateEvent = updateEvents()[0]
    expect(firstUpdateEvent).toBeInstanceOf(CustomEvent)
    if (!firstUpdateEvent) {
      throw new Error("Expected first service worker update event")
    }

    // Becomes the controller and its event is handled, but this tab has not
    // accepted. Its consent state now records controllerchange for.
    mockRegistration.waiting = null
    mockServiceWorkerContainer.controller = firstWaitingWorker
    swListeners["controllerchange"]()
    expect(window.location.reload).not.toHaveBeenCalled()

    // Becomes current before this tab handles the queued controllerchange.
    // Clicking the still-visible prompt must not use the sticky eligibility.
    const secondWorker = { postMessage: vi.fn() }
    mockServiceWorkerContainer.controller = secondWorker
    await firstUpdateEvent.detail.update()
    expect(window.location.reload).not.toHaveBeenCalled()

    // The queued event creates independent consent state for. still needs
    // this tab's own prompt action before a reload is allowed.
    swListeners["controllerchange"]()
    expect(window.location.reload).not.toHaveBeenCalled()
    const secondUpdateEvent = updateEvents()[1]
    expect(secondUpdateEvent).toBeInstanceOf(CustomEvent)
    if (!secondUpdateEvent) {
      throw new Error("Expected second service worker update event")
    }
    await secondUpdateEvent.detail.update()
    expect(window.location.reload).toHaveBeenCalledOnce()
    await secondUpdateEvent.detail.update()
    swListeners["controllerchange"]()
    expect(window.location.reload).toHaveBeenCalledOnce()
  })

  it("does not reload without update approval when the first claim event was missed while waiting for ready", async () => {
    let resolveReady!: (registration: any) => void
    const ready = new Promise<any>((resolve) => {
      resolveReady = resolve
    })
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      ready,
    }
    let controller: ServiceWorker | null = null
    const mockServiceWorkerContainer = new EventTarget() as EventTarget & {
      controller: ServiceWorker | null
      ready: Promise<any>
      register: ReturnType<typeof vi.fn>
    }
    Object.defineProperty(mockServiceWorkerContainer, "controller", {
      get: () => controller,
    })
    mockServiceWorkerContainer.ready = ready
    mockServiceWorkerContainer.register = vi.fn().mockResolvedValue(mockRegistration)
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    const registrationPromise = registerServiceWorker()
    controller = { postMessage: vi.fn() } as unknown as ServiceWorker
    // The first-claim event fires before registration reaches `ready`, so this
    // native EventTarget correctly has no listener to receive it.
    mockServiceWorkerContainer.dispatchEvent(new Event("controllerchange"))
    expect(window.location.reload).not.toHaveBeenCalled()

    resolveReady(mockRegistration)
    await registrationPromise

    controller = { postMessage: vi.fn() } as unknown as ServiceWorker
    mockServiceWorkerContainer.dispatchEvent(new Event("controllerchange"))

    expect(window.location.reload).not.toHaveBeenCalled()
  })

  it("ignores a queued initial claim and does not reload after an unaccepted update", async () => {
    let resolveReady!: (registration: any) => void
    const ready = new Promise<any>((resolve) => {
      resolveReady = resolve
    })
    const mockRegistration: any = {
      active: { postMessage: vi.fn() },
      ready,
    }
    let controller: ServiceWorker | null = null
    const mockServiceWorkerContainer = new EventTarget() as EventTarget & {
      controller: ServiceWorker | null
      ready: Promise<any>
      register: ReturnType<typeof vi.fn>
    }
    Object.defineProperty(mockServiceWorkerContainer, "controller", {
      get: () => controller,
    })
    mockServiceWorkerContainer.ready = ready
    mockServiceWorkerContainer.register = vi.fn().mockResolvedValue(mockRegistration)
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
      onLine: true,
    })

    const registrationPromise = registerServiceWorker()
    controller = { postMessage: vi.fn() } as unknown as ServiceWorker
    resolveReady(mockRegistration)
    await registrationPromise

    // The initial controller is already assigned when the listener is added;
    // delivering its still-queued event must not look like an update.
    mockServiceWorkerContainer.dispatchEvent(new Event("controllerchange"))
    expect(window.location.reload).not.toHaveBeenCalled()

    controller = { postMessage: vi.fn() } as unknown as ServiceWorker
    mockServiceWorkerContainer.dispatchEvent(new Event("controllerchange"))
    expect(window.location.reload).not.toHaveBeenCalled()
  })

  describe("a first install that fails", () => {
    const failedInstallDiagnostic = (args: readonly unknown[]) =>
      args[0] === "Service worker registration failed" &&
      args[1] instanceof Error &&
      args[1].message === "Service worker installation failed"

    /** A registration whose worker is still installing; tests drive its state. */
    const installingRegistration = () => {
      let stateChange: (() => void) | undefined
      const worker = {
        state: "installing",
        addEventListener: vi.fn((event: string, listener: () => void) => {
          if (event === "statechange") stateChange = listener
        }),
      }
      const registration: Record<string, unknown> = {
        installing: worker,
        waiting: null,
        active: null,
        addEventListener: vi.fn(),
      }
      return {
        worker,
        registration,
        change: (state: string) => {
          worker.state = state
          // A failed or replaced worker leaves the registration's slot first.
          if (state === "redundant" && registration.installing === worker) {
            registration.installing = null
          }
          stateChange?.()
        },
        listening: () => vi.waitFor(() => expect(stateChange).toBeDefined()),
      }
    }

    const stubContainer = (register: ReturnType<typeof vi.fn>) => {
      let activate!: (registration: unknown) => void
      const container = {
        controller: null,
        ready: new Promise((resolve) => (activate = resolve)),
        register,
        addEventListener: vi.fn(),
      }
      vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })
      return { container, activate }
    }

    it("settles as failed instead of waiting for readiness, so the next call registers again", async () => {
      const failing = installingRegistration()
      const recovered: any = { installing: null, active: {}, addEventListener: vi.fn() }
      const register = vi.fn().mockResolvedValueOnce(failing.registration)
      const { activate } = stubContainer(register)
      const statuses: string[] = []
      const recordStatus = (event: Event) => {
        statuses.push((event as CustomEvent<ServiceWorkerBootstrapEventDetail>).detail.status)
      }
      window.addEventListener(SERVICE_WORKER_BOOTSTRAP_EVENT, recordStatus)

      await withExpectedConsole("error", failedInstallDiagnostic, async () => {
        const first = registerServiceWorker("/install-fails.js")
        await failing.listening()
        failing.change("redundant")
        await expect(first).resolves.toBeNull()
      })
      expect(statuses).toEqual(["failed"])

      register.mockImplementationOnce(async () => {
        activate(recovered)
        return recovered
      })
      await expect(registerServiceWorker("/install-fails.js")).resolves.toBe(recovered)
      window.removeEventListener(SERVICE_WORKER_BOOTSTRAP_EVENT, recordStatus)
      expect(register).toHaveBeenCalledTimes(2)
      expect(statuses).toEqual(["failed", "ready"])
    })

    it("keeps waiting for readiness without an error when a blocking browser registers nothing", async () => {
      // Playwright's `serviceWorkers: "block"` resolves register() to undefined.
      const register = vi.fn().mockResolvedValue(undefined)
      stubContainer(register)
      let settled = false
      const markSettled = () => {
        settled = true
      }
      void registerServiceWorker("/blocked.js").then(markSettled, markSettled)

      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(settled).toBe(false)
    })

    it("ignores the worker's intermediate states until it is active", async () => {
      const installing = installingRegistration()
      const register = vi.fn().mockResolvedValue(installing.registration)
      const { activate } = stubContainer(register)

      const registering = registerServiceWorker("/intermediate.js")
      await installing.listening()
      installing.change("installed")
      installing.change("activating")
      activate(installing.registration)

      await expect(registering).resolves.toBe(installing.registration)
    })

    it("does not fail an install that is merely installed, whatever the registration lists", async () => {
      const installing = installingRegistration()
      const register = vi.fn().mockResolvedValue(installing.registration)
      const { activate } = stubContainer(register)

      const registering = registerServiceWorker("/installed-unlisted.js")
      await installing.listening()
      installing.registration.installing = null
      installing.change("installed")
      activate(installing.registration)

      await expect(registering).resolves.toBe(installing.registration)
    })

    it.each([
      ["installing", { state: "installing" }],
      ["waiting", { state: "installed" }],
      ["active", { state: "activated", postMessage: vi.fn() }],
    ])(
      "keeps waiting when a newer %s worker replaced the redundant one",
      async (slot, replacement) => {
        const installing = installingRegistration()
        const register = vi.fn().mockResolvedValue(installing.registration)
        const { activate } = stubContainer(register)

        const registering = registerServiceWorker(`/superseded-${slot}.js`)
        await installing.listening()
        installing.registration[slot] = replacement
        installing.change("redundant")
        activate(installing.registration)

        await expect(registering).resolves.toBe(installing.registration)
      }
    )
  })

  describe("after a sign-out removed the registration", () => {
    // Clear-Site-Data unregisters the worker: every slot of the old object is
    // emptied, the page loses its controller, and `container.ready` (settled once
    // per document) keeps answering with that dead object.
    const liveRegistration = () => ({
      installing: null as object | null,
      waiting: null,
      active: { postMessage: vi.fn() } as { postMessage: () => void } | null,
      addEventListener: vi.fn(),
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    })

    const stubPage = (ready: object, register: ReturnType<typeof vi.fn>) => {
      const container = Object.assign(new EventTarget(), {
        controller: null as object | null,
        ready: Promise.resolve(ready),
        register,
      })
      vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })
      return container
    }

    it("registers again and takes the dead registration's page listeners down", async () => {
      const removed = liveRegistration()
      const fresh = liveRegistration()
      const register = vi.fn().mockResolvedValueOnce(removed).mockResolvedValueOnce(fresh)
      const container = stubPage(removed, register)
      container.controller = removed.active
      const prompts: Event[] = []
      const recordPrompt = (event: Event) => prompts.push(event)
      window.addEventListener(PWA_REFRESH_EVENT, recordPrompt)

      await expect(registerServiceWorker("/removed.js")).resolves.toBe(removed)
      await expect(registerServiceWorker("/removed.js")).resolves.toBe(removed)
      expect(register).toHaveBeenCalledTimes(1)

      removed.active = null
      container.controller = null
      await expect(registerServiceWorker("/removed.js")).resolves.toBe(fresh)
      expect(register).toHaveBeenCalledTimes(2)

      removed.sync.register.mockClear()
      fresh.sync.register.mockClear()
      window.dispatchEvent(new Event("online"))
      document.dispatchEvent(new Event("visibilitychange"))
      expect(removed.sync.register).not.toHaveBeenCalled()
      expect(fresh.sync.register).toHaveBeenCalledTimes(2)

      // The first claim of the new worker is not an update of the dead one.
      container.controller = fresh.active
      container.dispatchEvent(new Event("controllerchange"))
      expect(prompts).toHaveLength(0)
      window.removeEventListener(PWA_REFRESH_EVENT, recordPrompt)
    })

    const installing = () => {
      let stateChange: (() => void) | undefined
      const worker = {
        state: "installing",
        postMessage: vi.fn(),
        addEventListener: vi.fn((_event: string, listener: () => void) => {
          stateChange = listener
        }),
      }
      const registration = {
        installing: worker as object | null,
        waiting: null,
        active: null as object | null,
        addEventListener: vi.fn(),
      }
      return {
        registration,
        change: (state: string) => {
          worker.state = state
          if (state === "activated") registration.active = worker
          if (state !== "installing") registration.installing = null
          stateChange?.()
        },
        listening: () => vi.waitFor(() => expect(stateChange).toBeDefined()),
      }
    }

    it("waits for the new worker instead of trusting the settled `ready`", async () => {
      const fresh = installing()
      stubPage({ active: null }, vi.fn().mockResolvedValue(fresh.registration))
      let settled = false
      const registering = registerServiceWorker("/stale-ready.js").then((registration) => {
        settled = true
        return registration
      })

      // Every step here is a promise: all of them run without a clock.
      const promisesSettled = async () => {
        for (let step = 0; step < 50; step += 1) await Promise.resolve()
      }
      await fresh.listening()
      await promisesSettled()
      fresh.change("installed")
      await promisesSettled()
      expect(settled).toBe(false)

      fresh.change("activated")
      await expect(registering).resolves.toBe(fresh.registration)
    })

    it("reports a failed install while `ready` still answers with the removed one", async () => {
      const fresh = installing()
      stubPage({ active: null }, vi.fn().mockResolvedValue(fresh.registration))

      await withExpectedConsole("error", "Service worker registration failed", async () => {
        const registering = registerServiceWorker("/stale-ready-fails.js")
        await fresh.listening()
        fresh.change("redundant")
        await expect(registering).resolves.toBeNull()
      })
    })
  })

  it("returns null and logs when register throws an error", async () => {
    const mockServiceWorkerContainer = {
      register: vi.fn().mockRejectedValue(new Error("Network Error")),
    }
    vi.stubGlobal("navigator", {
      serviceWorker: mockServiceWorkerContainer,
    })

    let bootstrapStatus: ServiceWorkerBootstrapEventDetail["status"] | undefined
    window.addEventListener(
      SERVICE_WORKER_BOOTSTRAP_EVENT,
      (event) => {
        bootstrapStatus = (event as CustomEvent<ServiceWorkerBootstrapEventDetail>).detail.status
      },
      { once: true }
    )
    const result = await withExpectedConsole("error", "Service worker registration failed", () =>
      registerServiceWorker()
    )
    expect(result).toBeNull()
    expect(bootstrapStatus).toBe("failed")
  })
})
