import { describe, expect, it } from "vitest"
import { parseCacheVersion } from "../cache"

describe("parseCacheVersion", () => {
  it("accepts finite numbers and rejects non-finite numbers", () => {
    expect(parseCacheVersion(42)).toBe(42)
    expect(parseCacheVersion(0)).toBe(0)
    expect(parseCacheVersion(Number.NaN)).toBeUndefined()
    expect(parseCacheVersion(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(parseCacheVersion(Number.NEGATIVE_INFINITY)).toBeUndefined()
  })

  it("rejects blank strings and non-finite numeric strings", () => {
    expect(parseCacheVersion("")).toBeUndefined()
    expect(parseCacheVersion("   ")).toBeUndefined()
    expect(parseCacheVersion("Infinity")).toBeUndefined()
    expect(parseCacheVersion("-Infinity")).toBeUndefined()
    expect(parseCacheVersion("NaN")).toBeUndefined()
  })

  it("parses trimmed numeric strings and ISO dates", () => {
    expect(parseCacheVersion(" 123 ")).toBe(123)
    const iso = "2026-06-01T12:00:00.000Z"
    expect(parseCacheVersion(iso)).toBe(Date.parse(iso))
    expect(parseCacheVersion("not-a-version")).toBeUndefined()
    expect(parseCacheVersion(null)).toBeUndefined()
  })
})
