import { describe, expect, it } from "vitest"
import {
  formatEventDateInput,
  formatInstantForCampusInput,
  resolveCampusEventDateRange,
  resolveCampusWallTime,
} from "@/utils/eventDateTime"

describe("eventDateTime edge cases", () => {
  it("rejects wall-time inputs with leading or trailing characters", () => {
    expect(resolveCampusWallTime("x2026-01-15T10:00", "UTC")).toEqual({ status: "invalid" })
    expect(resolveCampusWallTime("2026-01-15T10:00:00", "UTC")).toEqual({ status: "invalid" })
    expect(formatEventDateInput("x2026-01-15T10:00", "UTC")).toBe("")
    expect(formatEventDateInput("2026-01-15T10:00:00", "UTC")).toBe("")
  })

  it("accepts numeric +/-HH:MM offsets and rejects trailing characters or malformed offsets", () => {
    expect(formatInstantForCampusInput("2026-06-15T10:00:00-04:00", "America/New_York")).toBe(
      "2026-06-15T10:00"
    )
    expect(formatInstantForCampusInput("2026-06-15T17:00:00+03:00", "America/New_York")).toBe(
      "2026-06-15T10:00"
    )
    expect(formatEventDateInput("2026-06-15T10:00:00-04:00", "America/New_York")).toBe(
      "2026-06-15T10:00"
    )
    expect(formatInstantForCampusInput("2026-01-15T10:00:00Z ", "UTC")).toBe("")
    expect(formatInstantForCampusInput("2026-05-01 10:00:00 GMT+03:00 (Moscow)", "UTC")).toBe("")
    expect(formatInstantForCampusInput("2026-06-15T10:00:00+3:00", "UTC")).toBe("")
    expect(formatInstantForCampusInput("2026-06-15T10:00:00+03:0", "UTC")).toBe("")
    expect(
      resolveCampusEventDateRange("2026-01-15T10:00:00Z ", "2026-01-15T11:00:00Z", "UTC")
    ).toMatchObject({
      startError: "invalid",
      valid: false,
    })
  })

  it("rejects year 0000 and minutes past 59 as invalid wall values", () => {
    expect(resolveCampusWallTime("0000-01-15T10:00", "UTC")).toEqual({ status: "invalid" })
    expect(formatEventDateInput("0000-01-15T10:00", "UTC")).toBe("")
    expect(resolveCampusWallTime("2026-01-15T10:60", "UTC")).toEqual({ status: "invalid" })
    expect(formatEventDateInput("2026-01-15T10:60", "UTC")).toBe("")
  })

  it("accepts inclusive boundaries for year 0001, year 9999, minute 59, and 59-second LMT offsets", () => {
    expect(resolveCampusWallTime("0001-01-15T10:00", "UTC")).toEqual({
      status: "valid",
      epochMilliseconds: Date.parse("0001-01-15T10:00:00.000Z"),
      iso: "0001-01-15T10:00:00.000Z",
    })
    expect(resolveCampusWallTime("9999-06-15T10:00", "UTC")).toEqual({
      status: "valid",
      epochMilliseconds: Date.parse("9999-06-15T10:00:00.000Z"),
      iso: "9999-06-15T10:00:00.000Z",
    })
    expect(resolveCampusWallTime("2026-01-15T10:59", "UTC")).toEqual({
      status: "valid",
      epochMilliseconds: Date.parse("2026-01-15T10:59:00.000Z"),
      iso: "2026-01-15T10:59:00.000Z",
    })
    expect(resolveCampusWallTime("1880-06-15T10:00", "Asia/Tokyo")).toEqual({
      status: "valid",
      epochMilliseconds: Date.parse("1880-06-15T00:41:01.000Z"),
      iso: "1880-06-15T00:41:01.000Z",
    })
  })

  it.each([
    ["Europe/Moscow", "9999-12-31T20:00:00.000Z"],
    ["America/New_York", "+010000-01-01T04:00:00.000Z"],
  ])("resolves the last evening of year 9999 in %s", (timeZone, iso) => {
    // The offsets are sampled around the typed time, partly in year 10000.
    expect(resolveCampusWallTime("9999-12-31T23:00", timeZone)).toEqual({
      status: "valid",
      epochMilliseconds: Date.parse(iso),
      iso,
    })
  })

  it("rejects skipped date-line days, 30-minute DST gaps, and sub-minute LMT gaps as nonexistent", () => {
    // Pacific/Apia skipped 2011-12-30 completely when crossing the International Date Line (+24h).
    expect(resolveCampusWallTime("2011-12-30T10:00", "Pacific/Apia")).toEqual({
      status: "nonexistent",
    })
    // Australia/Lord_Howe springs forward 30 minutes from 02:00 to 02:30.
    expect(resolveCampusWallTime("2026-10-04T02:15", "Australia/Lord_Howe")).toEqual({
      status: "nonexistent",
    })
    // America/Manaus jumped +4 seconds from LMT (-04:00:04) to -04:00:00 at 1914-01-01T00:00.
    expect(resolveCampusWallTime("1914-01-01T00:00", "America/Manaus")).toEqual({
      status: "nonexistent",
    })
  })

  it("zero-pads years shorter than four digits when formatting instants for campus input", () => {
    expect(formatInstantForCampusInput("0042-06-15T10:00:00.000Z", "UTC")).toBe("0042-06-15T10:00")
  })

  it("returns an empty string for null, undefined, or empty values in formatEventDateInput", () => {
    expect(formatEventDateInput("", "UTC")).toBe("")
    expect(formatEventDateInput(null, "UTC")).toBe("")
    expect(formatEventDateInput(undefined, "UTC")).toBe("")
  })

  it("marks range resolution invalid when the campus timezone is missing or invalid", () => {
    expect(resolveCampusEventDateRange("2026-06-15T10:00", "2026-06-15T11:00", null)).toEqual({
      startsAt: null,
      endsAt: null,
      startError: "timezoneUnavailable",
      endError: "timezoneUnavailable",
      valid: false,
    })
    expect(
      resolveCampusEventDateRange("2026-06-15T10:00", "2026-06-15T11:00", "Not/AZone")
    ).toEqual({
      startsAt: null,
      endsAt: null,
      startError: "timezoneUnavailable",
      endError: "timezoneUnavailable",
      valid: false,
    })
  })
})
