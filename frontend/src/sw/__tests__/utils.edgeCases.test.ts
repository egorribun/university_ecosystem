import { describe, expect, it } from "vitest"

import { sanitizeValue } from "../utils"

describe("service-worker sanitizeValue edge cases", () => {
  it("blocks a top-level prototype key while preserving empty-string keys", () => {
    const input: Record<string, unknown> = {
      prototype: { polluted: true },
      "": "kept-empty-key",
      safe: "value",
    }

    const sanitized = sanitizeValue(input) as Record<string, unknown>

    expect(Object.prototype.hasOwnProperty.call(sanitized, "prototype")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(sanitized, "")).toBe(true)
    expect(sanitized[""]).toBe("kept-empty-key")
    expect(sanitized.safe).toBe("value")
  })

  it("omits keys whose sanitized values are undefined instead of storing undefined own properties", () => {
    const input = {
      kept: "ok",
      missing: undefined,
      callback: () => "ignored",
      marker: Symbol("ignored"),
    }

    const sanitized = sanitizeValue(input) as Record<string, unknown>

    expect(Object.keys(sanitized)).toEqual(["kept"])
    expect(Object.prototype.hasOwnProperty.call(sanitized, "missing")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(sanitized, "callback")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(sanitized, "marker")).toBe(false)
  })
})
