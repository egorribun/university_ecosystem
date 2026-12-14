import { afterEach, describe, expect, it, vi } from "vitest"

import { getBrowserTimeZone } from "../browserTimeZone"

const stubZone = (resolved: () => Intl.ResolvedDateTimeFormatOptions) =>
  vi
    .spyOn(Intl, "DateTimeFormat")
    .mockImplementation(() => ({ resolvedOptions: resolved }) as Intl.DateTimeFormat)

afterEach(() => {
  vi.restoreAllMocks()
})

describe("getBrowserTimeZone", () => {
  it("returns the IANA zone the browser reports", () => {
    stubZone(() => ({ timeZone: "Europe/Moscow" }) as Intl.ResolvedDateTimeFormatOptions)

    expect(getBrowserTimeZone()).toBe("Europe/Moscow")
  })

  it("reads a real zone name from the runtime", () => {
    const zone = getBrowserTimeZone()

    expect(zone).not.toBeNull()
    expect(() => new Intl.DateTimeFormat("en", { timeZone: zone! })).not.toThrow()
  })

  it("returns null for an empty or oversized zone name", () => {
    stubZone(() => ({ timeZone: "" }) as Intl.ResolvedDateTimeFormatOptions)
    expect(getBrowserTimeZone()).toBeNull()

    stubZone(() => ({ timeZone: "x".repeat(65) }) as Intl.ResolvedDateTimeFormatOptions)
    expect(getBrowserTimeZone()).toBeNull()
  })

  it("returns null when the platform cannot resolve a zone", () => {
    stubZone(() => {
      throw new RangeError("Invalid time zone")
    })

    expect(getBrowserTimeZone()).toBeNull()
  })
})
