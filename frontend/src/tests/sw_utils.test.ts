import { describe, expect, test, vi } from "vitest"
import { isOnline, broadcastMessage } from "@/sw/utils"
import { warn, error } from "@/sw/logger"

describe("Service Worker Utils", () => {
  test("isOnline returns true/false based on navigator", () => {
    const originalNavigator = globalThis.navigator

    // 1. undefined navigator
    Object.defineProperty(globalThis, "navigator", {
      value: undefined,
      writable: true,
      configurable: true,
    })
    expect(isOnline()).toBe(true)

    // 2. online = false
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: false },
      writable: true,
      configurable: true,
    })
    expect(isOnline()).toBe(false)

    // 3. online = true
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true },
      writable: true,
      configurable: true,
    })
    expect(isOnline()).toBe(true)

    // restore
    Object.defineProperty(globalThis, "navigator", {
      value: originalNavigator,
      writable: true,
      configurable: true,
    })
  })

  test("broadcastMessage sends messages to window clients", async () => {
    const mockPostMessage = vi.fn()
    const mockClients = {
      matchAll: vi.fn(async () => [
        { postMessage: mockPostMessage },
        { postMessage: mockPostMessage },
      ]),
    }

    const originalSelf = globalThis.self
    Object.defineProperty(globalThis, "self", {
      value: {
        clients: mockClients,
      },
      writable: true,
      configurable: true,
    })

    await broadcastMessage({ hello: "world" })
    expect(mockPostMessage).toHaveBeenCalledTimes(2)
    expect(mockPostMessage).toHaveBeenCalledWith({ hello: "world" })

    Object.defineProperty(globalThis, "self", {
      value: originalSelf,
      writable: true,
      configurable: true,
    })
  })

  test("logger warn and error under DEV mode", () => {
    const originalDev = import.meta.env.DEV
    import.meta.env.DEV = true

    const spyWarn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const spyError = vi.spyOn(console, "error").mockImplementation(() => {})

    warn("test warn")
    error("test error")

    expect(spyWarn).toHaveBeenCalledWith("[SW]", "test warn")
    expect(spyError).toHaveBeenCalledWith("[SW]", "test error")

    spyWarn.mockRestore()
    spyError.mockRestore()
    import.meta.env.DEV = originalDev
  })
})
