// Behavioral mutation tests for sw/offlineDeadLetterListener.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { reportOfflineDeadLetter } from "@/app/webVitals"
import { OFFLINE_DEAD_LETTER_MESSAGE_TYPE } from "@/constants/serviceWorkerMessages"
import { installOfflineDeadLetterListener } from "../offlineDeadLetterListener"

vi.mock("@/app/webVitals", () => ({ reportOfflineDeadLetter: vi.fn() }))

function createMockServiceWorker(): ServiceWorker {
  return Object.assign(new EventTarget(), {
    scriptURL: "http://localhost/sw.js",
    state: "activated" as const,
    onerror: null,
    onstatechange: null,
    postMessage: vi.fn(),
  })
}

function createDirectContainer() {
  const controller = createMockServiceWorker()
  const listeners: Array<(event: MessageEvent) => void> = []

  const container: ServiceWorkerContainer = Object.assign(new EventTarget(), {
    controller,
    oncontrollerchange: null,
    onmessage: null,
    onmessageerror: null,
    ready: new Promise<ServiceWorkerRegistration>(() => undefined),
    getRegistration: vi.fn<ServiceWorkerContainer["getRegistration"]>(),
    getRegistrations: vi.fn<ServiceWorkerContainer["getRegistrations"]>(),
    register: vi.fn<ServiceWorkerContainer["register"]>(),
    startMessages: vi.fn(),
    addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
      if (type === "message" && typeof listener === "function") {
        listeners.push((event: MessageEvent) => listener(event))
      }
    },
  })

  const sendDirect = (data: unknown, source: ServiceWorker | null = controller) => {
    const event = new MessageEvent("message", { data })
    Object.defineProperty(event, "source", { value: source })
    for (const listener of listeners) {
      listener(event)
    }
  }

  return { container, controller, sendDirect }
}

const VALID_NOTICE = {
  type: OFFLINE_DEAD_LETTER_MESSAGE_TYPE,
  store: "pending-mutations",
  reason: "retries-exhausted:network",
}

describe("offlineDeadLetterListener edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(["prefix-pending-mutations", "evil/pending-reports", "xpending-navigations"])(
    "rejects store name %s that does not start with the pending- prefix",
    (prefixedStore) => {
      const { container, sendDirect } = createDirectContainer()
      installOfflineDeadLetterListener(container)

      sendDirect({ ...VALID_NOTICE, store: prefixedStore })
      expect(reportOfflineDeadLetter).not.toHaveBeenCalled()

      sendDirect(VALID_NOTICE)
      expect(reportOfflineDeadLetter).toHaveBeenCalledExactlyOnceWith({
        store: VALID_NOTICE.store,
        reason: VALID_NOTICE.reason,
      })
    }
  )

  it("rejects callable objects even when they expose matching dead-letter properties", () => {
    const { container, sendDirect } = createDirectContainer()
    installOfflineDeadLetterListener(container)

    const callablePayload = Object.assign(() => undefined, {
      type: OFFLINE_DEAD_LETTER_MESSAGE_TYPE,
      store: "pending-mutations",
      reason: "network",
    })

    expect(() => sendDirect(callablePayload)).not.toThrow()
    expect(reportOfflineDeadLetter).not.toHaveBeenCalled()
  })

  it.each([null, undefined, false, 0, "", "offline-dead-letter"])(
    "ignores non-object payload %j without throwing",
    (payload) => {
      const { container, sendDirect } = createDirectContainer()
      installOfflineDeadLetterListener(container)

      expect(() => sendDirect(payload)).not.toThrow()
      expect(reportOfflineDeadLetter).not.toHaveBeenCalled()
    }
  )
})
