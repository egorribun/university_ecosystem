/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope

import { clientsClaim } from "workbox-core"

import {
  initApiCaching,
  clearSessionCaches,
  setSessionHash,
  purgeLegacyCaches,
  purgeLegacyOfflineDatabase,
  suspendSessionCaches,
} from "./sw/api"
import { error } from "./sw/logger"
import { initMediaCaching, handleMediaRequest } from "./sw/media"
import { initPrecaching } from "./sw/precaching"
import { initPushHandlers } from "./sw/push"

/**
 * World-Class Modular Service Worker Entry Point
 */
async function bootstrap() {
  try {
    // 1. Core Workbox setup
    // Keep updates waiting until the user chooses the existing update action.
    clientsClaim()

    // 2. Initialize modules
    initPrecaching()
    initApiCaching()
    initMediaCaching()
    initPushHandlers()
    await Promise.all([purgeLegacyCaches(), purgeLegacyOfflineDatabase()])

    // 3. Register testing helper
    self.__SW_TESTING__ = {
      handleMediaRequest,
    }
  } catch (err) {
    error("SW bootstrap failed", err)
  }
}

// Start bootstrap
bootstrap()

import { SERVICE_WORKER_MESSAGE_TYPES } from "./constants/serviceWorkerMessages"

// Global Message Listener
self.addEventListener("message", (event) => {
  // Require both data and a traceable source — messages without a source
  // (e.g. from BroadcastChannel or non-Window clients) are rejected to
  // prevent future code paths from accidentally bypassing origin validation.
  if (!event.data) return
  if (!event.source || !("url" in event.source)) return

  // Use event.origin (browser-enforced per HTML)
  // instead of deriving origin from WindowClient.url.
  // WindowClient.url is a mutable JS property that a compromised page or extension
  // could potentially spoof; event.origin is set by the browser from the sender's
  // Realm and cannot be overridden by JavaScript code.
  const swOrigin = self.location.origin
  if (!event.origin || event.origin !== swOrigin) {
    if (import.meta.env.DEV) {
      console.warn("[SW] Rejected postMessage from foreign origin:", event.origin)
    }
    return
  }

  switch (event.data.type) {
    case SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING:
      self.skipWaiting()
      break
    case SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY: {
      // Strict type guard — sessionHash must be a non-empty string of reasonable length
      // to prevent null/object/oversized-string injection via postMessage.
      const hash = event.data.sessionHash
      if (hash == null) {
        event.waitUntil(clearSessionCaches())
      } else if (typeof hash === "string" && hash.trim().length > 0 && hash.length <= 128) {
        const scope =
          typeof event.data.sessionScope === "string" ? event.data.sessionScope : undefined
        setSessionHash(hash, scope)
        try {
          event.ports[0]!.postMessage(true)
        } catch {
          // The receipt is optional: a page that sent no port, or whose port is
          // gone, cannot undo the applied SET.
        }
      }
      break
    }
    case SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE:
      event.waitUntil(clearSessionCaches())
      break
    case SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE:
      event.waitUntil(suspendSessionCaches())
      break
  }
})
