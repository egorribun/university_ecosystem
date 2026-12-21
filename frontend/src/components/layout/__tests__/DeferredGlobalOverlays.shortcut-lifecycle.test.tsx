import { describe, expect, it, vi } from "vitest"
import { createDeferredOverlayStore } from "../DeferredGlobalOverlays"

vi.mock("@/push/pushMessageBus", () => ({
  ensurePushMessageBridge: vi.fn(),
}))

function createKeydown(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key,
    ...init,
  })
}

describe("DeferredGlobalOverlays shortcut lifecycle", () => {
  it("ignores bare k and Ctrl+A before search attaches", () => {
    const store = createDeferredOverlayStore()
    const unsubscribe = store.subscribe(vi.fn())
    let unsubscribeOpen: (() => void) | undefined

    try {
      const bareK = createKeydown("k", { code: "KeyK" })
      document.dispatchEvent(bareK)

      expect(bareK.defaultPrevented).toBe(false)
      const openAfterBareK = vi.fn()
      unsubscribeOpen = store.subscribeOpenRequest(openAfterBareK)
      expect(openAfterBareK).not.toHaveBeenCalled()
      unsubscribeOpen()
      unsubscribeOpen = undefined

      const ctrlA = createKeydown("a", { code: "KeyA", ctrlKey: true })
      document.dispatchEvent(ctrlA)

      expect(ctrlA.defaultPrevented).toBe(false)
      const openAfterCtrlA = vi.fn()
      unsubscribeOpen = store.subscribeOpenRequest(openAfterCtrlA)
      expect(openAfterCtrlA).not.toHaveBeenCalled()
    } finally {
      unsubscribeOpen?.()
      unsubscribe()
    }
  })

  it("promotes overlays on Ctrl+K even when a document listener stops propagation to window", () => {
    const store = createDeferredOverlayStore()
    const notify = vi.fn()
    const unsubscribe = store.subscribe(notify)
    const stopPropagationOnDocument = (event: KeyboardEvent) => {
      event.stopPropagation()
    }
    document.addEventListener("keydown", stopPropagationOnDocument)

    try {
      const ordinaryKey = createKeydown("x", { code: "KeyX" })
      document.dispatchEvent(ordinaryKey)
      expect(store.getSnapshot()).toBe(false)
      expect(notify).not.toHaveBeenCalled()

      const shortcut = createKeydown("k", { code: "KeyK", ctrlKey: true })
      document.dispatchEvent(shortcut)

      expect(shortcut.defaultPrevented).toBe(true)
      expect(store.getSnapshot()).toBe(true)
      expect(notify).toHaveBeenCalledOnce()
    } finally {
      document.removeEventListener("keydown", stopPropagationOnDocument)
      unsubscribe()
    }
  })

  it("keeps a newer open-request subscription active when a superseded unsubscriber runs", () => {
    const store = createDeferredOverlayStore()
    const unsubscribe = store.subscribe(vi.fn())
    const firstListener = vi.fn()
    const secondListener = vi.fn()
    const unsubFirst = store.subscribeOpenRequest(firstListener)
    const unsubSecond = store.subscribeOpenRequest(secondListener)

    try {
      unsubFirst()

      const shortcutWhileSecondActive = createKeydown("k", { code: "KeyK", ctrlKey: true })
      document.dispatchEvent(shortcutWhileSecondActive)

      expect(shortcutWhileSecondActive.defaultPrevented).toBe(false)
      expect(firstListener).not.toHaveBeenCalled()
      expect(secondListener).not.toHaveBeenCalled()

      unsubSecond()

      const shortcutAfterSecondLeaves = createKeydown("k", { code: "KeyK", ctrlKey: true })
      document.dispatchEvent(shortcutAfterSecondLeaves)
      expect(shortcutAfterSecondLeaves.defaultPrevented).toBe(true)

      const thirdListener = vi.fn()
      const unsubThird = store.subscribeOpenRequest(thirdListener)
      expect(thirdListener).toHaveBeenCalledOnce()
      unsubThird()
    } finally {
      unsubSecond()
      unsubFirst()
      unsubscribe()
    }
  })
})
