import { describe, expect, it } from "vitest"

import { isExpiredOtherSessionRecord, OTHER_SESSION_RECORD_TTL_MS } from "../replayPolicy"

const SEVEN_DAYS_MS = 604_800_000

describe("replayPolicy edge cases", () => {
  it("sets OTHER_SESSION_RECORD_TTL_MS to exactly seven days in milliseconds", () => {
    expect(OTHER_SESSION_RECORD_TTL_MS).toBe(SEVEN_DAYS_MS)
    expect(isExpiredOtherSessionRecord(1_000, 1_000 + SEVEN_DAYS_MS - 1)).toBe(false)
    expect(isExpiredOtherSessionRecord(1_000, 1_000 + SEVEN_DAYS_MS)).toBe(true)
  })
})
