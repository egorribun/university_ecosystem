import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  buildLessonsByDay,
  getEndTimeStr,
  getTimeStr,
  type Lesson,
} from "@/components/schedule/scheduleUtils"

// Fixed wall-clock so TTL math is deterministic.
const FIXED_NOW = new Date("2026-06-16T12:00:00.000Z")

const makeLesson = (overrides: Partial<Lesson> = {}): Lesson => ({
  id: "l1",
  weekday: "Monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  ...overrides,
})

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
  vi.setSystemTime(FIXED_NOW)
})

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
})

// ---------------------------------------------------------------------------
// extractHHMM via getTimeStr / getEndTimeStr
// ---------------------------------------------------------------------------
describe("getTimeStr / getEndTimeStr (extractHHMM regex)", () => {
  it("returns '' for null/undefined/empty time fields", () => {
    expect(getTimeStr(makeLesson({ start_time: null }))).toBe("")
    expect(getTimeStr(makeLesson({ start_time: "" }))).toBe("")
    expect(getEndTimeStr(makeLesson({ end_time: null }))).toBe("")
  })

  it("extracts HH:MM from a plain HH:MM string", () => {
    expect(getTimeStr(makeLesson({ start_time: "09:30" }))).toBe("09:30")
  })

  it("extracts the first HH:MM match from an ISO datetime", () => {
    expect(getTimeStr(makeLesson({ start_time: "2026-06-16T08:05:00Z" }))).toBe("08:05")
  })

  it("extracts HH:MM from an HH:MM:SS string", () => {
    expect(getEndTimeStr(makeLesson({ end_time: "14:45:00" }))).toBe("14:45")
  })

  it("returns '' when no HH:MM pattern exists (regex no-match branch)", () => {
    expect(getTimeStr(makeLesson({ start_time: "morning" }))).toBe("")
    // Single-digit-hour formats lack the required two-digit pair.
    expect(getTimeStr(makeLesson({ start_time: "9:30" }))).toBe("")
  })
})

// ---------------------------------------------------------------------------
// buildLessonsByDay
// ---------------------------------------------------------------------------
describe("buildLessonsByDay", () => {
  it("groups lessons by weekday and sorts each day by start time", () => {
    const schedule: Lesson[] = [
      makeLesson({ id: "m2", weekday: "Monday", start_time: "11:00" }),
      makeLesson({ id: "m1", weekday: "Monday", start_time: "09:00" }),
      makeLesson({ id: "t1", weekday: "Tuesday", start_time: "10:00" }),
    ]
    const result = buildLessonsByDay(schedule, ["Monday", "Tuesday"])

    expect([...result.keys()]).toEqual(["Monday", "Tuesday"])
    expect(result.get("Monday")?.map((l) => l.id)).toEqual(["m1", "m2"])
    expect(result.get("Tuesday")?.map((l) => l.id)).toEqual(["t1"])
  })

  it("creates an empty array entry for a weekday with no lessons", () => {
    const result = buildLessonsByDay([makeLesson({ weekday: "Monday" })], ["Monday", "Wednesday"])
    expect(result.get("Wednesday")).toEqual([])
  })

  it("returns an empty map when no weekdays are supplied", () => {
    const result = buildLessonsByDay([makeLesson()], [])
    expect(result.size).toBe(0)
  })
})
