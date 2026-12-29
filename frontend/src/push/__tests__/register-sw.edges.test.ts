import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerServiceWorker } from "../register-sw"
import {
  clearPendingServiceWorkerUpdate,
  getPendingServiceWorkerUpdate,
  PWA_REFRESH_EVENT,
  SERVICE_WORKER_BOOTSTRAP_EVENT,
  type ServiceWorkerBootstrapEventDetail,
  type ServiceWorkerUpdateEventDetail,
} from "@/app/pwaEvents"
import { SERVICE_WORKER_MESSAGE_TYPES } from "@/constants/serviceWorkerMessages"

type TrackedListener = {
  type: string
  listener: EventListenerOrEventListenerObject
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve()
  }
}

const trackBootstrapStatuses = () => {
  const statuses: ServiceWorkerBootstrapEventDetail["status"][] = []
  window.addEventListener(SERVICE_WORKER_BOOTSTRAP_EVENT, (event) => {
    if (event instanceof CustomEvent) {
      statuses.push((event.detail as ServiceWorkerBootstrapEventDetail).status)
    }
  })
  return statuses
}

describe("registerServiceWorker lifecycle edges", () => {
  let originalLocation: Location
  let originalVisibilityDescriptor: PropertyDescriptor | undefined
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

    originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    })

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
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor)
    } else {
      Reflect.deleteProperty(document, "visibilityState")
    }
    Object.defineProperty(window, "location", {
      value: originalLocation,
      writable: true,
      configurable: true,
    })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("reuses the in-flight registration task while register() is still pending", async () => {
    let resolveRegister: ((value: object) => void) | undefined
    const pendingRegister = new Promise<object>((resolve) => {
      resolveRegister = resolve
    })
    const activeWorker = { state: "activated", postMessage: vi.fn() }
    const registration = Object.assign(new EventTarget(), {
      active: activeWorker,
      waiting: null,
      installing: null,
    })
    const container = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: Promise.resolve(registration),
      register: vi.fn().mockReturnValue(pendingRegister),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const path = "/sw-in-flight-dedup.js"
    const first = registerServiceWorker(path)
    const second = registerServiceWorker(path)

    expect(second).toBe(first)
    expect(container.register).toHaveBeenCalledTimes(1)

    if (!resolveRegister) throw new Error("register resolver was not initialized")
    resolveRegister(registration)

    await expect(first).resolves.toBe(registration)
    await expect(second).resolves.toBe(registration)
  })

  it.each(["active", "waiting", "installing"] as const)(
    "reuses the settled registration task while only %s is present",
    async (slot) => {
      const stateBySlot = {
        active: "activated",
        waiting: "installed",
        installing: "installing",
      } as const
      const worker = Object.assign(new EventTarget(), {
        state: stateBySlot[slot],
        postMessage: vi.fn(),
      })
      const registration = Object.assign(new EventTarget(), {
        active: slot === "active" ? worker : null,
        waiting: slot === "waiting" ? worker : null,
        installing: slot === "installing" ? worker : null,
      })
      const container = Object.assign(new EventTarget(), {
        controller: null as object | null,
        ready: Promise.resolve(registration),
        register: vi.fn().mockResolvedValue(registration),
      })
      vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

      const path = `/sw-keep-${slot}.js`
      const first = registerServiceWorker(path)
      await expect(first).resolves.toBe(registration)

      const second = registerServiceWorker(path)
      expect(second).toBe(first)
      expect(container.register).toHaveBeenCalledTimes(1)
    }
  )

  it("re-registers and releases listeners once all workers are gone", async () => {
    const oldWorker = { state: "activated", postMessage: vi.fn() }
    const oldSyncRegister = vi.fn().mockResolvedValue(undefined)
    const oldRegistration = Object.assign(new EventTarget(), {
      active: oldWorker as object | null,
      waiting: null as object | null,
      installing: null as object | null,
      sync: { register: oldSyncRegister },
    })

    const newWorker = { state: "activated", postMessage: vi.fn() }
    const newSyncRegister = vi.fn().mockResolvedValue(undefined)
    const newRegistration = Object.assign(new EventTarget(), {
      active: newWorker as object | null,
      waiting: null as object | null,
      installing: null as object | null,
      sync: { register: newSyncRegister },
    })

    const register = vi.fn().mockResolvedValueOnce(oldRegistration)
    register.mockResolvedValueOnce(newRegistration)
    const container = Object.assign(new EventTarget(), {
      controller: oldWorker as object | null,
      ready: Promise.resolve(oldRegistration),
      register,
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const updates: ServiceWorkerUpdateEventDetail[] = []
    window.addEventListener(PWA_REFRESH_EVENT, (event) => {
      if (event instanceof CustomEvent) {
        updates.push(event.detail as ServiceWorkerUpdateEventDetail)
      }
    })

    const path = "/sw-reregister-after-removal.js"
    const first = registerServiceWorker(path)
    await expect(first).resolves.toBe(oldRegistration)

    oldRegistration.active = null
    oldRegistration.waiting = null
    oldRegistration.installing = null
    container.controller = null
    container.ready = Promise.resolve(newRegistration)

    const second = registerServiceWorker(path)
    expect(second).not.toBe(first)
    await expect(second).resolves.toBe(newRegistration)
    expect(container.register).toHaveBeenCalledTimes(2)

    oldSyncRegister.mockClear()
    newSyncRegister.mockClear()
    oldWorker.postMessage.mockClear()
    newWorker.postMessage.mockClear()

    window.dispatchEvent(new Event("online"))
    expect(oldSyncRegister).not.toHaveBeenCalled()
    expect(newSyncRegister).toHaveBeenCalledTimes(1)
    expect(newWorker.postMessage).toHaveBeenCalledTimes(1)
    expect(newWorker.postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE,
    })

    newSyncRegister.mockClear()
    newWorker.postMessage.mockClear()

    document.dispatchEvent(new Event("visibilitychange"))
    expect(oldSyncRegister).not.toHaveBeenCalled()
    expect(newSyncRegister).toHaveBeenCalledTimes(1)
    expect(newWorker.postMessage).toHaveBeenCalledTimes(1)
    expect(newWorker.postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE,
    })

    container.controller = newWorker
    container.dispatchEvent(new Event("controllerchange"))
    expect(updates).toHaveLength(0)
    expect(reloadMock).not.toHaveBeenCalled()
  })

  it("waits for activation when container.ready returns a dead registration", async () => {
    const deadRegistration = Object.assign(new EventTarget(), {
      active: null,
      waiting: null,
      installing: null,
    })
    const installingWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const registration = Object.assign(new EventTarget(), {
      active: null as object | null,
      waiting: null as object | null,
      installing: installingWorker as object | null,
    })
    const container = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: Promise.resolve(deadRegistration),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const statuses = trackBootstrapStatuses()
    let settled = false
    let result: ServiceWorkerRegistration | null | undefined
    const task = registerServiceWorker("/sw-dead-ready-activates.js")
    void task.then((value) => {
      settled = true
      result = value
    })

    await flushMicrotasks()
    expect(settled).toBe(false)

    installingWorker.state = "installed"
    installingWorker.dispatchEvent(new Event("statechange"))
    await flushMicrotasks()
    expect(settled).toBe(false)

    installingWorker.state = "activated"
    registration.active = installingWorker
    registration.installing = null
    installingWorker.dispatchEvent(new Event("statechange"))
    await flushMicrotasks()

    expect(settled).toBe(true)
    expect(result).toBe(registration)
    expect(statuses).toEqual(["ready"])
  })

  it("drops a failed install behind a dead ready registration for retry", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const deadRegistration = Object.assign(new EventTarget(), {
      active: null,
      waiting: null,
      installing: null,
    })
    const failedWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const failedRegistration = Object.assign(new EventTarget(), {
      active: null as object | null,
      waiting: null as object | null,
      installing: failedWorker as object | null,
    })
    const retryWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const retryRegistration = Object.assign(new EventTarget(), {
      active: null as object | null,
      waiting: null as object | null,
      installing: retryWorker as object | null,
    })
    const register = vi.fn().mockResolvedValueOnce(failedRegistration)
    register.mockResolvedValueOnce(retryRegistration)
    const container = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: Promise.resolve(deadRegistration),
      register,
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const statuses = trackBootstrapStatuses()
    const path = "/sw-dead-ready-redundant-retry.js"

    let firstSettled = false
    let firstResult: ServiceWorkerRegistration | null | undefined
    const firstTask = registerServiceWorker(path)
    void firstTask.then((value) => {
      firstSettled = true
      firstResult = value
    })

    await flushMicrotasks()
    expect(firstSettled).toBe(false)

    failedWorker.state = "redundant"
    failedRegistration.installing = null
    failedRegistration.waiting = null
    failedRegistration.active = null
    failedWorker.dispatchEvent(new Event("statechange"))
    await flushMicrotasks()

    expect(firstSettled).toBe(true)
    expect(firstResult).toBeNull()
    expect(statuses).toEqual(["failed"])
    expect(errorSpy).toHaveBeenCalledTimes(1)

    let secondSettled = false
    let secondResult: ServiceWorkerRegistration | null | undefined
    const secondTask = registerServiceWorker(path)
    void secondTask.then((value) => {
      secondSettled = true
      secondResult = value
    })

    await flushMicrotasks()
    expect(container.register).toHaveBeenCalledTimes(2)
    expect(secondSettled).toBe(false)

    retryWorker.state = "activated"
    retryRegistration.active = retryWorker
    retryRegistration.installing = null
    retryWorker.dispatchEvent(new Event("statechange"))
    await flushMicrotasks()

    expect(secondSettled).toBe(true)
    expect(secondResult).toBe(retryRegistration)
    expect(statuses).toEqual(["failed", "ready"])
  })

  it("resolves immediately when ready returns another active registration", async () => {
    const otherActiveRegistration = Object.assign(new EventTarget(), {
      active: { state: "activated", postMessage: vi.fn() },
      waiting: null,
      installing: null,
    })
    const installingWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const registration = Object.assign(new EventTarget(), {
      active: null,
      waiting: null,
      installing: installingWorker,
    })
    const container = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: Promise.resolve(otherActiveRegistration),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const statuses = trackBootstrapStatuses()
    let settled = false
    let result: ServiceWorkerRegistration | null | undefined
    void registerServiceWorker("/sw-other-active-ready.js").then((value) => {
      settled = true
      result = value
    })

    await flushMicrotasks()
    expect(settled).toBe(true)
    expect(result).toBe(registration)
    expect(statuses).toEqual(["ready"])
  })

  it("resolves without failing when container.ready returns undefined", async () => {
    const installingWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const registration = Object.assign(new EventTarget(), {
      active: null,
      waiting: null,
      installing: installingWorker,
    })
    const container = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: Promise.resolve(undefined),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const statuses = trackBootstrapStatuses()
    let settled = false
    let result: ServiceWorkerRegistration | null | undefined
    void registerServiceWorker("/sw-undefined-ready.js").then((value) => {
      settled = true
      result = value
    })

    await flushMicrotasks()
    expect(settled).toBe(true)
    expect(result).toBe(registration)
    expect(statuses).toEqual(["ready"])
  })

  it("resolves when installing activates while ready never settles", async () => {
    const installingWorker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    })
    const registration = Object.assign(new EventTarget(), {
      active: null as object | null,
      waiting: null as object | null,
      installing: installingWorker as object | null,
    })
    const container = Object.assign(new EventTarget(), {
      controller: null as object | null,
      ready: new Promise(() => {}),
      register: vi.fn().mockResolvedValue(registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container, onLine: true })

    const statuses = trackBootstrapStatuses()
    let settled = false
    let result: ServiceWorkerRegistration | null | undefined
    void registerServiceWorker("/sw-pending-ready-activates.js").then((value) => {
      settled = true
      result = value
    })

    await flushMicrotasks()
    expect(settled).toBe(false)

    installingWorker.state = "activated"
    registration.active = installingWorker
    registration.installing = null
    installingWorker.dispatchEvent(new Event("statechange"))
    await flushMicrotasks()

    expect(settled).toBe(true)
    expect(result).toBe(registration)
    expect(statuses).toEqual(["ready"])
  })
})
