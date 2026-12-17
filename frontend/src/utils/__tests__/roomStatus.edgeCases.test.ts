import { afterEach, describe, expect, it, vi } from "vitest"
import { getRoomStatus } from "../roomStatus"

describe("getRoomStatus edge cases", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("parses campus wall datetimes without seconds and rejects prefixed or internal-zone strings", () => {
    const now = new Date("2026-05-01T10:00:00Z")

    expect(
      getRoomStatus(
        "A-101",
        [{ room: "A-101", start_time: "2026-05-01T09:00", end_time: "2026-05-01T10:05" }],
        "UTC",
        now
      )
    ).toEqual({ status: "busy", busyUntil: "10:05" })

    expect(
      getRoomStatus(
        "A-101",
        [
          {
            room: "A-101",
            start_time: "prefix 2026-05-01T09:00:00Z",
            end_time: "2026-05-01T11:00:00Z",
          },
        ],
        "UTC",
        now
      )
    ).toEqual({ status: "free" })

    expect(
      getRoomStatus(
        "A-101",
        [
          {
            room: "A-101",
            start_time: "2026-05-01TZ09:00:00",
            end_time: "2026-05-01T11:00:00",
          },
        ],
        "UTC",
        now
      )
    ).toEqual({ status: "free" })
  })

  it("accepts minute 59 boundary and zero-pads single-digit busyUntil hours and minutes", () => {
    const now = new Date("2026-05-01T10:00:00Z")

    expect(
      getRoomStatus(
        "B-202",
        [{ room: "B-202", start_time: "09:59", end_time: "10:59" }],
        "UTC",
        now
      )
    ).toEqual({ status: "busy", busyUntil: "10:59" })

    expect(
      getRoomStatus(
        "B-202",
        [
          {
            room: "B-202",
            start_time: "2026-05-01T08:00:00Z",
            end_time: "2026-05-01T09:05:00Z",
          },
        ],
        "UTC",
        new Date("2026-05-01T08:30:00Z")
      )
    ).toEqual({ status: "busy", busyUntil: "09:05" })
  })

  it("handles reordered or non-integer Intl formatToParts entries safely", () => {
    const now = new Date("2026-05-01T10:00:00Z")
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts")

    spy.mockReturnValueOnce([
      { type: "literal", value: " " },
      { type: "hour", value: "10" },
      { type: "literal", value: ":" },
      { type: "minute", value: "15" },
    ])
    expect(
      getRoomStatus(
        "C-303",
        [{ room: "C-303", start_time: "10:00", end_time: "11:00" }],
        "UTC",
        now
      )
    ).toEqual({ status: "busy", busyUntil: "11:00" })

    spy.mockReturnValueOnce([
      { type: "hour", value: "10" },
      { type: "literal", value: ":" },
      { type: "minute", value: "15.5" },
    ])
    expect(
      getRoomStatus(
        "C-303",
        [{ room: "C-303", start_time: "10:00", end_time: "11:00" }],
        "UTC",
        now
      )
    ).toBeNull()
  })
})
