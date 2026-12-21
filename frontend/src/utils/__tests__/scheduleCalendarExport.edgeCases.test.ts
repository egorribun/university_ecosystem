import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { Lesson, WeekdayConfig } from "@/components/schedule/scheduleUtils"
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

  it("reports a calendar year before 100 as unavailable instead of exporting a shifted date", () => {
    // Monday 0099-12-14 is a valid key, but Date.UTC would read year 99 as 1999 when moving on from it.
    const result = selectGoogleCalendarLesson(
      makeInput({
        now: new Date("0100-12-17T18:00:00Z"),
        weekOffset: -52,
        schedule: [makeLesson({ weekday: "monday" })],
      })
    )

    expect(result).toEqual({ status: "unavailable" })
  })

  it("rejects hours past 23 and minutes past 59 as invalid times", () => {
    for (const [start_time, end_time] of [
      ["24:00", "24:30"],
      ["09:60", "10:30"],
      ["09:00", "10:75"],
      ["09:00", "25:00"],
    ] as const) {
      const result = selectGoogleCalendarLesson(
        makeInput({ schedule: [makeLesson({ start_time, end_time })] })
      )
      expect(result).toEqual({ status: "invalid-time" })
    }
  })

  describe("when the host clock is west of the campus", () => {
    let previousTimezone: string | undefined

    beforeEach(() => {
      previousTimezone = process.env.TZ
      process.env.TZ = "America/Los_Angeles"
    })

    afterEach(() => {
      if (previousTimezone === undefined) delete process.env.TZ
      else process.env.TZ = previousTimezone
    })

    it("takes the week parity from the selected calendar Monday, not from the host's local date", () => {
      // 2026-10-19 is ISO week 43 (odd). Midnight UTC that Monday is still Sunday evening in Los Angeles (week 42).
      const result = selectGoogleCalendarLesson(
        makeInput({
          schedule: [
            makeLesson({ id: "even-week", parity: "even", start_time: "08:00", end_time: "09:00" }),
            makeLesson({ id: "odd-week", parity: "odd", start_time: "09:00", end_time: "10:00" }),
          ],
          now: new Date("2026-10-19T12:00:00Z"),
          timeZone: "Europe/Moscow",
        })
      )

      expect(result).toMatchObject({ status: "ready", lesson: { id: "odd-week" } })
    })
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
  })

  it.each([
    [
      "weekday rank",
      [
        makeLesson({ id: "z-mon", weekday: "monday", start_time: "14:00", end_time: "15:00" }),
        makeLesson({ id: "a-tue", weekday: "tuesday", start_time: "08:00", end_time: "09:00" }),
      ],
      "z-mon",
    ],
    [
      "start time",
      [
        makeLesson({ id: "z-early", start_time: "08:00", end_time: "09:00" }),
        makeLesson({ id: "a-late", start_time: "14:00", end_time: "15:00" }),
      ],
      "z-early",
    ],
    [
      "lesson ID",
      [
        makeLesson({ id: "b-id", start_time: "09:00" }),
        makeLesson({ id: "a-id", start_time: "09:00" }),
      ],
      "a-id",
    ],
  ])("keeps the best candidate by %s when it arrives first", (_rule, lessons, id) => {
    const result = selectGoogleCalendarLesson(makeInput({ schedule: lessons }))

    expect(result).toMatchObject({ status: "ready", lesson: { id } })
  })

  it("keeps the first of two otherwise identical lessons", () => {
    const result = selectGoogleCalendarLesson(
      makeInput({
        schedule: [
          makeLesson({ id: "same", room: "first-room" }),
          makeLesson({ id: "same", room: "second-room" }),
        ],
      })
    )

    expect(result).toMatchObject({ status: "ready", lesson: { room: "first-room" } })
  })
})
