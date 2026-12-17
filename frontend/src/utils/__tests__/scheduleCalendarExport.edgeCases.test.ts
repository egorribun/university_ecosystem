import { afterEach, describe, expect, it, vi } from "vitest"
import type { Lesson, WeekdayConfig } from "@/components/schedule/scheduleUtils"
import * as campusTimezone from "@/utils/campusTimezone"
import { selectGoogleCalendarLesson } from "../scheduleCalendarExport"

type SelectionInput = Parameters<typeof selectGoogleCalendarLesson>[0]

const ALL_WEEKDAYS: WeekdayConfig[] = [
  { id: "mon", backend: ["monday"], long: "Monday", short: "Mon" },
  { id: "tue", backend: ["tuesday"], long: "Tuesday", short: "Tue" },
  { id: "wed", backend: ["wednesday"], long: "Wednesday", short: "Wed" },
  { id: "thu", backend: ["thursday"], long: "Thursday", short: "Thu" },
  { id: "fri", backend: ["friday"], long: "Friday", short: "Fri" },
  { id: "sat", backend: ["saturday"], long: "Saturday", short: "Sat" },
  { id: "sun", backend: ["sunday"], long: "Sunday", short: "Sun" },
]

function makeLesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: "lesson-1",
    group_id: "group-1",
    weekday: "monday",
    parity: "both",
    subject: "Calculus",
    teacher: "Euler",
    room: "A-101",
    lesson_type: "lecture",
    start_time: "09:00",
    end_time: "10:30",
    ...overrides,
  }
}

function makeInput(overrides: Partial<SelectionInput> = {}): SelectionInput {
  return {
    schedule: [makeLesson()],
    weekdayConfigs: ALL_WEEKDAYS,
    visibleWeekdays: ALL_WEEKDAYS.map((day) => day.backend[0]!),
    selectedGroup: "group-1",
    now: new Date("2026-10-19T12:00:00Z"), // Monday
    weekOffset: 0,
    timeZone: "UTC",
    available: true,
    ...overrides,
  }
}

describe("selectGoogleCalendarLesson edge cases", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("maps mon, wed, thu, fri, and sat weekday configs to exact week offsets", () => {
    const cases: Array<[string, string]> = [
      ["monday", "2026-10-19"],
      ["wednesday", "2026-10-21"],
      ["thursday", "2026-10-22"],
      ["friday", "2026-10-23"],
      ["saturday", "2026-10-24"],
    ]

    for (const [weekday, expectedDateKey] of cases) {
      const result = selectGoogleCalendarLesson(
        makeInput({
          schedule: [makeLesson({ weekday })],
          visibleWeekdays: [weekday],
        })
      )
      expect(result).toMatchObject({
        status: "ready",
        occurrence: { dateKey: expectedDateKey, timeZone: "UTC" },
      })
    }
  })

  it("accepts 20:00-23:59 times and rejects zero-duration lessons", () => {
    const evening = selectGoogleCalendarLesson(
      makeInput({
        schedule: [makeLesson({ start_time: "22:00", end_time: "23:30" })],
      })
    )
    expect(evening.status).toBe("ready")

    const zeroLength = selectGoogleCalendarLesson(
      makeInput({
        schedule: [makeLesson({ start_time: "10:00", end_time: "10:00" })],
      })
    )
    expect(zeroLength).toEqual({ status: "invalid-time" })
  })

  it("rejects whitespace-only selectedGroup even when lessons omit group_id", () => {
    const result = selectGoogleCalendarLesson(
      makeInput({
        selectedGroup: "   ",
        schedule: [makeLesson({ group_id: undefined })],
      })
    )
    expect(result).toEqual({ status: "unavailable" })
  })

  it("returns unavailable before shifting when campusMidnight parses to NaN on 5-digit years", () => {
    const shiftSpy = vi.spyOn(campusTimezone, "shiftCampusDateKey")
    const result = selectGoogleCalendarLesson(
      makeInput({
        now: new Date("+010000-01-01T12:00:00Z"),
        weekOffset: 0,
      })
    )
    expect(result).toEqual({ status: "unavailable" })
    expect(shiftSpy).not.toHaveBeenCalled()
  })

  it("returns unavailable (not empty) when Monday date key is invalid or mismatches selectedMondayTime", () => {
    expect(
      selectGoogleCalendarLesson(
        makeInput({
          schedule: [],
          now: new Date("0001-06-01T12:00:00Z"),
          weekOffset: 0,
        })
      )
    ).toEqual({ status: "unavailable" })

    expect(
      selectGoogleCalendarLesson(
        makeInput({
          schedule: [],
          now: new Date("9999-12-31T12:00:00Z"),
          weekOffset: 1,
        })
      )
    ).toEqual({ status: "unavailable" })

    // Negative 6-digit extended ISO year ("-100010-06-25") parses with Date.parse but is not YYYY-MM-DD.
    expect(
      selectGoogleCalendarLesson(
        makeInput({
          schedule: [],
          now: new Date("2026-10-19T12:00:00Z"),
          weekOffset: -5_324_000,
        })
      )
    ).toEqual({ status: "unavailable" })
  })

  it("evaluates occurrence parity using UTC rather than host local calendar date", () => {
    const origGetDate = Date.prototype.getDate
    vi.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
      // Simulate a host behind UTC where Monday 00:00Z falls on Sunday of the prior ISO week.
      if (this.getTime() === Date.parse("2026-10-19T00:00:00Z")) {
        return 18
      }
      return origGetDate.call(this)
    })

    // 2026-10-19 is ISO week 43 (odd); Sunday 2026-10-18 is ISO week 42 (even).
    const result = selectGoogleCalendarLesson(
      makeInput({
        schedule: [makeLesson({ parity: "odd" })],
      })
    )
    expect(result.status).toBe("ready")
  })

  it("orders candidates by weekday rank first, then start time, then stable lesson ID", () => {
    // Earlier weekday rank (monday) must win over later weekday (tuesday) despite later start time and higher ID.
    const byRank = selectGoogleCalendarLesson(
      makeInput({
        schedule: [
          makeLesson({
            id: "a-tue-early",
            weekday: "tuesday",
            start_time: "08:00",
            end_time: "09:00",
          }),
          makeLesson({
            id: "z-mon-late",
            weekday: "monday",
            start_time: "14:00",
            end_time: "15:00",
          }),
        ],
      })
    )
    expect(byRank).toMatchObject({ status: "ready", lesson: { id: "z-mon-late" } })

    // Equal rank and start time: lower ID wins regardless of input order; identical IDs preserve order.
    const byId = selectGoogleCalendarLesson(
      makeInput({
        schedule: [
          makeLesson({ id: "a-id", start_time: "09:00" }),
          makeLesson({ id: "c-id", start_time: "09:00" }),
          makeLesson({ id: "b-id", start_time: "09:00" }),
        ],
      })
    )
    expect(byId).toMatchObject({ status: "ready", lesson: { id: "a-id" } })

    const stableTie = selectGoogleCalendarLesson(
      makeInput({
        schedule: [
          makeLesson({ id: "same", subject: "First" }),
          makeLesson({ id: "same", subject: "Second" }),
        ],
      })
    )
    expect(stableTie).toMatchObject({ status: "ready", lesson: { subject: "First" } })
  })

  it("rejects a valid-format shifted occurrence dateKey whose timestamp disagrees with the weekday offset", () => {
    const realShift = campusTimezone.shiftCampusDateKey
    vi.spyOn(campusTimezone, "shiftCampusDateKey").mockImplementation((dateKey, days) => {
      if (days === 1) return "2026-10-22"
      return realShift(dateKey, days)
    })

    const result = selectGoogleCalendarLesson(
      makeInput({
        schedule: [makeLesson({ weekday: "tuesday" })],
        visibleWeekdays: ["tuesday"],
      })
    )
    expect(result).toEqual({ status: "unavailable" })
  })
})
