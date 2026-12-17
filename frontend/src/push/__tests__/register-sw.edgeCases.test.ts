// Behavioral mutation tests for register-sw.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerServiceWorker } from "../register-sw"
import {
  clearPendingServiceWorkerUpdate,
  getPendingServiceWorkerUpdate,
  PWA_REFRESH_EVENT,
  type ServiceWorkerUpdateEventDetail,
} from "@/app/pwaEvents"
import { SERVICE_WORKER_MESSAGE_TYPES } from "@/constants/serviceWorkerMessages"

type TrackedListener = {
  type: string
  listener: EventListenerOrEventListenerObject
}

describe("registerServiceWorker edge cases", () => {
  let originalLocation: Location
  let reloadMock: ReturnType<typeof vi.fn>
  const windowListeners: TrackedListener[] = []
  const documentListeners: TrackedListener[] = []

  beforeEach(() => {
    const originalWindowAdd: (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => void = window.addEventListener.bind(window)
    vi.spyOn(window, "addEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
      ) => {
        windowListeners.push({ type, listener })
        originalWindowAdd(type, listener, options)
      }
    )

    const originalDocumentAdd: (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => void = document.addEventListener.bind(document)
    vi.spyOn(document, "addEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
      ) => {
        documentListeners.push({ type, listener })
        originalDocumentAdd(type, listener, options)
      }
    )

    originalLocation = window.location
    reloadMock = vi.fn()
    const mockLocation: Location = Object.create(originalLocation)
    Object.defineProperty(mockLocation, "reload", {
      value: reloadMock,
      writable: true,
      configurable: true,
      enumerable: true,
    })
    Object.defineProperty(window, "location", {
      value: mockLocation,
      writable: true,
      configurable: true,
    })
  })

  afterEach(() => {
    for (const entry of windowListeners.splice(0)) {
      window.removeEventListener(entry.type, entry.listener)
    }
    for (const entry of documentListeners.splice(0)) {
      document.removeEventListener(entry.type, entry.listener)
    }
    clearPendingServiceWorkerUpdate(getPendingServiceWorkerUpdate())
    Object.defineProperty(window, "location", {
      value: originalLocation,
      writable: true,
      configurable: true,
    })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("resolves update acceptance safely when the waiting worker has no callable postMessage", async () => {
    const initialController = { postMessage: vi.fn() }
    const waitingWorker = { state: "installed" }
    const registration = Object.assign(new EventTarget(), {
      active: initialController,
      waiting: waitingWorker,
      installing: null,
    })
    const container = Object.assign(new EventTarget(), {
      controller: initialController as object | null,
      ready: Promise.resolve(registration),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const updates: ServiceWorkerUpdateEventDetail[] = []
    window.addEventListener(PWA_REFRESH_EVENT, (event) => {
      if (event instanceof CustomEvent) {
        updates.push(event.detail as ServiceWorkerUpdateEventDetail)
      }
    })

    await registerServiceWorker("/sw-waiting-without-postmessage.js")
    expect(updates).toHaveLength(1)

    await expect(updates[0]!.update()).resolves.toBeUndefined()
    expect(reloadMock).not.toHaveBeenCalled()

    container.controller = waitingWorker
    container.dispatchEvent(new Event("controllerchange"))
    expect(reloadMock).toHaveBeenCalledTimes(1)
  })

  it("requests queue processing and background sync when navigator.onLine is undefined", async () => {
    const controller = { postMessage: vi.fn() }
    const registerSync = vi.fn().mockResolvedValue(undefined)
    const registration = Object.assign(new EventTarget(), {
      active: null,
      waiting: null,
      installing: null,
      sync: { register: registerSync },
    })
    const container = Object.assign(new EventTarget(), {
      controller,
      ready: Promise.resolve(registration),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container })

    await registerServiceWorker("/sw-undefined-online.js")

    expect(controller.postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE,
    })
    expect(registerSync).toHaveBeenCalledWith("sync-offline-mutations")
  })

  it("ignores subsequent controller transitions and emits no new prompt after reload is requested", async () => {
    const initialController = { postMessage: vi.fn() }
    const firstUpdateWorker = { state: "installed", postMessage: vi.fn() }
    const subsequentWorker = { state: "activated", postMessage: vi.fn() }

    const registration = Object.assign(new EventTarget(), {
      active: initialController,
      waiting: firstUpdateWorker,
      installing: null,
    })
    const container = Object.assign(new EventTarget(), {
      controller: initialController as object | null,
      ready: Promise.resolve(registration),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const updates: ServiceWorkerUpdateEventDetail[] = []
    window.addEventListener(PWA_REFRESH_EVENT, (event) => {
      if (event instanceof CustomEvent) {
        updates.push(event.detail as ServiceWorkerUpdateEventDetail)
      }
    })

    await registerServiceWorker("/sw-ignore-after-reload.js")
    expect(updates).toHaveLength(1)

    await updates[0]!.update()
    container.controller = firstUpdateWorker
    container.dispatchEvent(new Event("controllerchange"))
    expect(reloadMock).toHaveBeenCalledTimes(1)

    container.controller = subsequentWorker
    container.dispatchEvent(new Event("controllerchange"))
    expect(updates).toHaveLength(1)
    expect(reloadMock).toHaveBeenCalledTimes(1)
  })

  it("does not emit an update prompt when controllerchange fires for the already-observed controller", async () => {
    const initialController = { postMessage: vi.fn() }
    const registration = Object.assign(new EventTarget(), {
      active: initialController,
      waiting: null,
      installing: null,
    })
    const container = Object.assign(new EventTarget(), {
      controller: initialController,
      ready: Promise.resolve(registration),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const updates: ServiceWorkerUpdateEventDetail[] = []
    window.addEventListener(PWA_REFRESH_EVENT, (event) => {
      if (event instanceof CustomEvent) {
        updates.push(event.detail as ServiceWorkerUpdateEventDetail)
      }
    })

    await registerServiceWorker("/sw-same-controller-event.js")
    container.dispatchEvent(new Event("controllerchange"))

    expect(updates).toHaveLength(0)
    expect(reloadMock).not.toHaveBeenCalled()
  })
})
