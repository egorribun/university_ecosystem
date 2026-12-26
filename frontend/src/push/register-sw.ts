import {
  dispatchServiceWorkerBootstrap,
  dispatchServiceWorkerUpdate,
  type ServiceWorkerUpdateEventDetail,
} from "@/app/pwaEvents"
import { createTrustedScriptURL } from "@/utils/trustedTypes"
import { logError } from "@/app/logger"
import { installReplayCredentialResponder } from "@/sw/replayCredentialResponder"
import { installOfflineDeadLetterListener } from "@/sw/offlineDeadLetterListener"
import {
  SERVICE_WORKER_MESSAGE_TYPES,
  type ServiceWorkerMessage,
} from "@/constants/serviceWorkerMessages"

const SKIP_WAITING_MESSAGE: ServiceWorkerMessage = {
  type: SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING,
}
const PROCESS_QUEUE_MESSAGE: ServiceWorkerMessage = {
  type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE,
}

const registrationTasksByContainer = new WeakMap<
  ServiceWorkerContainer,
  Map<string, Promise<ServiceWorkerRegistration | null>>
>()

const requestQueueProcessing = (
  registration: ServiceWorkerRegistration,
  serviceWorkerContainer: ServiceWorkerContainer
) => {
  const controller = serviceWorkerContainer.controller
  if (controller) {
    if (typeof controller.postMessage === "function") {
      controller.postMessage(PROCESS_QUEUE_MESSAGE)
    }
    return
  }

  if (registration.active && typeof registration.active.postMessage === "function") {
    registration.active.postMessage(PROCESS_QUEUE_MESSAGE)
  }
}

/**
 * Settles when a worker is active. A first install that fails (for example when
 * precaching cannot fetch an asset) leaves `container.ready` pending forever,
 * which would keep this registration task unsettled and block every later
 * attempt; it rejects instead so the task is dropped and can be registered again.
 * A browser that blocks service workers (Playwright's `serviceWorkers: "block"`)
 * resolves `register()` to nothing; that case keeps waiting for readiness
 * instead of failing on the missing registration.
 */
function waitForActiveWorker(
  registration: ServiceWorkerRegistration | undefined,
  serviceWorkerContainer: ServiceWorkerContainer
): Promise<unknown> {
  const installing = registration?.installing
  if (!registration || !installing) return serviceWorkerContainer.ready
  const installFailed = new Promise<never>((_resolve, reject) => {
    installing.addEventListener("statechange", () => {
      if (installing.state !== "redundant") return
      // A newer worker for the same registration supersedes this one; only a
      // registration left without any worker is a failed install.
      if (registration.installing || registration.waiting || registration.active) return
      reject(new Error("Service worker installation failed"))
    })
  })
  return Promise.race([serviceWorkerContainer.ready, installFailed])
}

export function registerServiceWorker(path = "/sw.js"): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) {
    dispatchServiceWorkerBootstrap("unsupported")
    return Promise.resolve(null)
  }

  const serviceWorkerContainer = navigator.serviceWorker
  const tasksByPath =
    registrationTasksByContainer.get(serviceWorkerContainer) ??
    new Map<string, Promise<ServiceWorkerRegistration | null>>()
  const existingTask = tasksByPath.get(path)
  if (existingTask) return existingTask

  const initialization = registerServiceWorkerOnce(path, serviceWorkerContainer)
  const sharedTask = initialization.then((registration) => {
    if (!registration) tasksByPath.delete(path)
    return registration
  })
  tasksByPath.set(path, sharedTask)
  registrationTasksByContainer.set(serviceWorkerContainer, tasksByPath)
  return sharedTask
}

async function registerServiceWorkerOnce(
  path: string,
  serviceWorkerContainer: ServiceWorkerContainer
): Promise<ServiceWorkerRegistration | null> {
  try {
    const scriptUrl = createTrustedScriptURL(path)
    const registration = await serviceWorkerContainer.register(scriptUrl as unknown as string, {
      scope: "/",
      updateViaCache: "none",
    })

    await waitForActiveWorker(registration, serviceWorkerContainer)

    type UpdateConsent = {
      accepted: boolean
      controllerChanged: boolean
      notified: boolean
    }
    const updateConsents = new WeakMap<ServiceWorker, UpdateConsent>()
    let reloadRequested = false
    const updateConsentFor = (worker: ServiceWorker): UpdateConsent => {
      const existing = updateConsents.get(worker)
      if (existing) return existing
      const consent: UpdateConsent = {
        accepted: false,
        controllerChanged: false,
        notified: false,
      }
      updateConsents.set(worker, consent)
      return consent
    }
    const reloadAfterAcceptedUpdate = (worker: ServiceWorker, consent: UpdateConsent) => {
      if (reloadRequested || !consent.accepted || !consent.controllerChanged) return
      if (serviceWorkerContainer.controller !== worker) return
      reloadRequested = true
      window.location.reload()
    }
    const showUpdateAvailable = (worker: ServiceWorker) => {
      const consent = updateConsentFor(worker)
      if (consent.notified) return
      consent.notified = true
      const detail: ServiceWorkerUpdateEventDetail = {
        update: async () => {
          // Consent belongs to this prompted worker, even if another tab has
          // already cleared registration.waiting and its controllerchange event
          // has not run in this page yet.
          consent.accepted = true
          if (registration.waiting === worker && typeof worker.postMessage === "function") {
            worker.postMessage(SKIP_WAITING_MESSAGE)
          }
          reloadAfterAcceptedUpdate(worker, consent)
        },
      }
      dispatchServiceWorkerUpdate(detail)
    }

    const registerBackgroundSync = () => {
      if (!("sync" in registration)) return Promise.resolve()

      return (
        registration as ServiceWorkerRegistration & {
          sync: { register: (tag: string) => Promise<void> }
        }
      ).sync
        .register("sync-offline-mutations")
        .catch(() => {
          // Background Sync is optional; queue processing already falls back
          // to the controller/active-worker postMessage path.
        })
    }

    const sendQueueSignal = () => {
      if (typeof navigator.onLine === "boolean" && !navigator.onLine) {
        return
      }
      const backgroundSync = registerBackgroundSync()
      requestQueueProcessing(registration, serviceWorkerContainer)
      return backgroundSync
    }

    // Answer the worker's replay-credential requests before it can ask for them.
    installReplayCredentialResponder(serviceWorkerContainer)
    // Record the worker's dead-letter notices for the page; independent of any signed-in account.
    installOfflineDeadLetterListener(serviceWorkerContainer)
    sendQueueSignal()

    window.addEventListener("online", sendQueueSignal)
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        sendQueueSignal()
      }
    })

    const waitingWorker = registration.waiting
    if (waitingWorker && serviceWorkerContainer.controller) {
      showUpdateAvailable(waitingWorker)
    }

    const observedWorkers = new WeakSet<ServiceWorker>()
    const observeInstallingWorker = (worker: ServiceWorker | null | undefined) => {
      if (!worker || observedWorkers.has(worker)) return
      observedWorkers.add(worker)

      if (worker.state === "installed") {
        if (serviceWorkerContainer.controller) {
          showUpdateAvailable(worker)
        }
        return
      }

      if (typeof worker.addEventListener !== "function") return

      const onStateChange = () => {
        if (worker.state === "installed" && serviceWorkerContainer.controller) {
          showUpdateAvailable(worker)
          worker.removeEventListener("statechange", onStateChange)
        } else if (worker.state === "redundant") {
          // A redundant worker never changes state again.
          worker.removeEventListener("statechange", onStateChange)
        }
      }

      worker.addEventListener("statechange", onStateChange)
    }

    observeInstallingWorker(registration.installing)

    if (registration && typeof registration.addEventListener === "function") {
      registration.addEventListener("updatefound", () => {
        observeInstallingWorker(registration.installing)
      })
    }

    // A first install only begins controlling this already-current document;
    // reloading here can discard a form the user started while precaching ran.
    // Consent and activation are paired by ServiceWorker object identity so
    // one tab's choice cannot authorize a later worker's controller change.
    // Compare worker identity because the first-claim event can still be queued
    // after ready resolves, even though its controller is already assigned.
    let observedController = serviceWorkerContainer.controller
    serviceWorkerContainer.addEventListener("controllerchange", () => {
      if (reloadRequested) return
      const currentController = serviceWorkerContainer.controller
      if (currentController === observedController) return
      const previousController = observedController
      observedController = currentController
      if (!previousController || !currentController) return
      const consent = updateConsentFor(currentController)
      consent.controllerChanged = true
      showUpdateAvailable(currentController)
      reloadAfterAcceptedUpdate(currentController, consent)
    })

    dispatchServiceWorkerBootstrap("ready")
    return registration
  } catch (error) {
    dispatchServiceWorkerBootstrap("failed")
    logError("Service worker registration failed", error)
    return null
  }
}
