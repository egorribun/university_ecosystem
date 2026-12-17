import { afterEach, describe, expect, it, vi } from "vitest"
import { getBrowserTimeZone } from "../browserTimeZone"

const stubZone = (resolved: () => Intl.ResolvedDateTimeFormatOptions) =>
  vi
    .spyOn(Intl, "DateTimeFormat")
    .mockImplementation(() => ({ resolvedOptions: resolved }) as Intl.DateTimeFormat)

afterEach(() => {
  vi.restoreAllMocks()
})

describe("getBrowserTimeZone edge cases", () => {
  it("accepts a time zone name of exactly 64 characters", () => {
    const exactMax = "x".repeat(64)
    stubZone(() => ({ timeZone: exactMax }) as Intl.ResolvedDateTimeFormatOptions)

    expect(getBrowserTimeZone()).toBe(exactMax)
  })
})
