import { describe, expect, test, vi } from "vitest"
import { warn, error } from "@/sw/logger"

describe("Service Worker Utils", () => {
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
