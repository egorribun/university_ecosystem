import { describe, expect, it } from "vitest"

import { formatLocalDateTime } from "../date"

describe("date formatLocalDateTime edge cases", () => {
  it("defaults to en-US when locale is omitted", () => {
    const date = new Date(2024, 5, 15, 14, 30)

    const defaultFormatted = formatLocalDateTime(date)
    const explicitFormatted = formatLocalDateTime(date, "en-US")

    expect(defaultFormatted).toBe(explicitFormatted)
    expect(defaultFormatted).toContain("Saturday")
    expect(defaultFormatted).toContain("Jun")
    expect(defaultFormatted).toContain("15")
  })
})
