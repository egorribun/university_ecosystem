import { describe, expect, it } from "vitest"
import { compareMessageOrder, messageEpochMicroseconds } from "../messageOrder"

describe("messageOrder edge cases", () => {
  it("pads 4- and 5-digit fractional seconds to microsecond precision", () => {
    const fourDigits = "2026-01-15T10:00:00.1234Z"
    const fiveDigits = "2026-01-15T10:00:00.12345Z"
    const fourZeroPrefix = "2026-01-15T10:00:00.12304Z"

    expect(messageEpochMicroseconds(fourDigits)).toBe(BigInt(Date.parse(fourDigits)) * 1000n + 400n)
    expect(messageEpochMicroseconds(fiveDigits)).toBe(BigInt(Date.parse(fiveDigits)) * 1000n + 450n)
    expect(
      compareMessageOrder(
        { id: "msg-b", created_at: fourZeroPrefix },
        { id: "msg-a", created_at: fourDigits }
      )
    ).toBe(-1)
  })

  it("ignores fractional microseconds unless followed by Z or a full two-digit timezone offset", () => {
    const truncatedOffset = "2026-01-15 10:00:00.123456+03:0"
    const fullOffset = "2026-01-15T10:00:00.123456+03:00"

    expect(Number.isFinite(Date.parse(truncatedOffset))).toBe(true)
    expect(messageEpochMicroseconds(truncatedOffset)).toBe(
      BigInt(Date.parse(truncatedOffset)) * 1000n
    )
    expect(messageEpochMicroseconds(fullOffset)).toBe(BigInt(Date.parse(fullOffset)) * 1000n + 456n)
    expect(
      compareMessageOrder(
        { id: "msg-1", created_at: truncatedOffset },
        { id: "msg-2", created_at: fullOffset }
      )
    ).toBe(-1)
  })
})
