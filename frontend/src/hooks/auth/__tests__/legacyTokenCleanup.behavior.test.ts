import { afterEach, describe, expect, it, vi } from "vitest"

import * as logger from "@/app/logger"
import { clearLegacyAccessToken } from "../legacyTokenCleanup"

describe("clearLegacyAccessToken fail-closed telemetry boundaries", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("returns false without throwing when both storage removal and warning logging fail", () => {
    vi.spyOn(logger, "logWarning").mockImplementation(() => {
      throw new Error("telemetry unavailable")
    })
    const failingStorage = {
      removeItem: () => {
        throw new DOMException("blocked", "SecurityError")
      },
    }

    expect(clearLegacyAccessToken(failingStorage)).toBe(false)
  })

  it("returns false without throwing when accessing removeItem getter throws", () => {
    vi.spyOn(logger, "logWarning").mockImplementation(() => undefined)
    const hostileStorage = {} as Pick<Storage, "removeItem">
    Object.defineProperty(hostileStorage, "removeItem", {
      configurable: true,
      get: () => {
        throw new DOMException("getter blocked", "SecurityError")
      },
    })

    expect(clearLegacyAccessToken(hostileStorage)).toBe(false)
  })

  it("returns false without throwing when both window.localStorage getter and warning logging fail", () => {
    vi.spyOn(logger, "logWarning").mockImplementation(() => {
      throw new Error("telemetry unavailable")
    })
    const blockedWindow = {}
    Object.defineProperty(blockedWindow, "localStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("blocked", "SecurityError")
      },
    })
    vi.stubGlobal("window", blockedWindow)

    expect(clearLegacyAccessToken()).toBe(false)
  })
})
