import { afterEach, describe, expect, it, vi } from "vitest"

import { getBrowserTimeZone } from "../browserTimeZone"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("getBrowserTimeZone edge cases", () => {
  it("accepts a time zone name of exactly 64 characters and rejects 65 characters", () => {
    const baseOptions = new Intl.DateTimeFormat().resolvedOptions()
    const exactMax = "x".repeat(64)
    const overMax = "x".repeat(65)

    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
    spy.mockReturnValueOnce({ ...baseOptions, timeZone: exactMax })
    expect(getBrowserTimeZone()).toBe(exactMax)

    spy.mockReturnValueOnce({ ...baseOptions, timeZone: overMax })
    expect(getBrowserTimeZone()).toBeNull()
  })
})
