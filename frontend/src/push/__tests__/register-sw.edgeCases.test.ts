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

  it("announces an update once when an already-installing worker reaches installed with a controller", async () => {
    const initialController = { postMessage: vi.fn() }
    const installingWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const registration = Object.assign(new EventTarget(), {
      active: initialController,
      waiting: null as object | null,
      installing: installingWorker as object | null,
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

    await registerServiceWorker("/sw-already-installing.js")
    expect(updates).toHaveLength(0)
    expect(installingWorker.postMessage).not.toHaveBeenCalled()

    installingWorker.state = "installed"
    registration.installing = null
    registration.waiting = installingWorker
    installingWorker.dispatchEvent(new Event("statechange"))

    expect(updates).toHaveLength(1)
    expect(installingWorker.postMessage).not.toHaveBeenCalled()

    await updates[0]!.update()
    expect(installingWorker.postMessage).toHaveBeenCalledTimes(1)
    expect(installingWorker.postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING,
    })
  })

  it("stops listening to an installing worker that turns redundant", async () => {
    const initialController = { postMessage: vi.fn() }
    const installingWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const registration = Object.assign(new EventTarget(), {
      active: initialController,
      waiting: null as object | null,
      installing: installingWorker as object | null,
    })
    const container = Object.assign(new EventTarget(), {
      controller: initialController as object | null,
      ready: Promise.resolve(registration),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })
    const updates: Event[] = []
    const collect = (event: Event) => updates.push(event)
    window.addEventListener(PWA_REFRESH_EVENT, collect)

    await registerServiceWorker("/sw-turns-redundant.js")
    installingWorker.state = "redundant"
    installingWorker.dispatchEvent(new Event("statechange"))
    // A browser never revives a redundant worker; only a listener left behind
    // could react to this.
    installingWorker.state = "installed"
    installingWorker.dispatchEvent(new Event("statechange"))

    expect(updates).toHaveLength(0)
    window.removeEventListener(PWA_REFRESH_EVENT, collect)
  })

  it("observes an already-installing worker only once even if updatefound also fires for it", async () => {
    const initialController = { postMessage: vi.fn() }
    const installingWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const addEventListenerSpy = vi.spyOn(installingWorker, "addEventListener")
    const registration = Object.assign(new EventTarget(), {
      active: initialController,
      waiting: null as object | null,
      installing: installingWorker as object | null,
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

    await registerServiceWorker("/sw-already-installing-updatefound.js")
    const statechangeCountAfterRegister = addEventListenerSpy.mock.calls.filter(
      ([type]) => type === "statechange"
    ).length

    registration.dispatchEvent(new Event("updatefound"))
    const statechangeCountAfterUpdateFound = addEventListenerSpy.mock.calls.filter(
      ([type]) => type === "statechange"
    ).length
    expect(statechangeCountAfterUpdateFound).toBe(statechangeCountAfterRegister)

    installingWorker.state = "installed"
    registration.installing = null
    registration.waiting = installingWorker
    installingWorker.dispatchEvent(new Event("statechange"))

    expect(updates).toHaveLength(1)
  })

  it("announces immediately if registration.installing is already installed with a controller and stays silent without a controller", async () => {
    const updates: ServiceWorkerUpdateEventDetail[] = []
    window.addEventListener(PWA_REFRESH_EVENT, (event) => {
      if (event instanceof CustomEvent) {
        updates.push(event.detail as ServiceWorkerUpdateEventDetail)
      }
    })

    const initialController = { postMessage: vi.fn() }
    const installedWithController = Object.assign(new EventTarget(), {
      state: "installed",
      postMessage: vi.fn(),
    })
    const regWithController = Object.assign(new EventTarget(), {
      active: initialController,
      waiting: null as object | null,
      installing: installedWithController as object | null,
    })
    const containerWithController = Object.assign(new EventTarget(), {
      controller: initialController as object | null,
      ready: Promise.resolve(regWithController),
      register: vi.fn().mockResolvedValue(regWithController),
    })
    vi.stubGlobal("navigator", { serviceWorker: containerWithController, onLine: true })

    await registerServiceWorker("/sw-installing-already-installed.js")
    expect(updates).toHaveLength(1)
    expect(installedWithController.postMessage).not.toHaveBeenCalled()

    updates.length = 0
    clearPendingServiceWorkerUpdate(getPendingServiceWorkerUpdate())

    const installedWithoutController = Object.assign(new EventTarget(), {
      state: "installed",
      postMessage: vi.fn(),
    })
    const regInstalledNoController = Object.assign(new EventTarget(), {
      active: null,
      waiting: null as object | null,
      installing: installedWithoutController as object | null,
    })
    const containerInstalledNoController = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: Promise.resolve(regInstalledNoController),
      register: vi.fn().mockResolvedValue(regInstalledNoController),
    })
    vi.stubGlobal("navigator", { serviceWorker: containerInstalledNoController, onLine: true })

    await registerServiceWorker("/sw-installing-already-installed-no-controller.js")
    expect(updates).toHaveLength(0)

    updates.length = 0
    clearPendingServiceWorkerUpdate(getPendingServiceWorkerUpdate())

    const installingWithoutController = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const regInstallingNoController = Object.assign(new EventTarget(), {
      active: null,
      waiting: null as object | null,
      installing: installingWithoutController as object | null,
    })
    const containerInstallingNoController = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: Promise.resolve(regInstallingNoController),
      register: vi.fn().mockResolvedValue(regInstallingNoController),
    })
    vi.stubGlobal("navigator", { serviceWorker: containerInstallingNoController, onLine: true })

    await registerServiceWorker("/sw-already-installing-no-controller.js")
    expect(updates).toHaveLength(0)

    installingWithoutController.state = "installed"
    regInstallingNoController.installing = null
    regInstallingNoController.waiting = installingWithoutController
    installingWithoutController.dispatchEvent(new Event("statechange"))
    expect(updates).toHaveLength(0)
  })
})
