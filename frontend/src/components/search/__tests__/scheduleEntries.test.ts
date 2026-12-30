import { describe, expect, it } from "vitest"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { getScheduleEntries, type LessonLabels } from "@/components/search/scheduleEntries"

const labels: LessonLabels = {
  weekdays: ["monday", "tuesday"],
  day: (weekday) => weekday.toUpperCase(),
  type: (type, display) => display ?? type ?? "",
  parity: (parity) => `${parity} week`,
}

const makeLesson = (patch: Partial<Lesson>): Lesson => ({
  id: "lesson-1",
  weekday: "monday",
  parity: "both",
  start_time: null,
  end_time: null,
  ...patch,
})

describe("getScheduleEntries group query parameter", () => {
  it("includes group_id for a student lesson without group_name", () => {
    const [entry] = getScheduleEntries(
      [makeLesson({ id: "lesson-1", group_id: "group-1", group_name: undefined })],
      labels
    )

    expect(entry?.url).toBe("/schedule?group=group-1&lesson=lesson-1")
  })

  it("includes group_id for a teacher lesson with group_name", () => {
    const [entry] = getScheduleEntries(
      [makeLesson({ id: "lesson-2", group_id: "group-2", group_name: "CS-201" })],
      labels
    )

    expect(entry?.url).toBe("/schedule?group=group-2&lesson=lesson-2")
  })

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["empty string", ""],
    ["whitespace", "   "],
  ])("omits group when group_id is %s", (_label, groupId) => {
    const [entry] = getScheduleEntries([makeLesson({ id: "lesson-3", group_id: groupId })], labels)

    expect(entry?.url).toBe("/schedule?lesson=lesson-3")
  })

  it("trims surrounding whitespace from group_id before encoding", () => {
    const [entry] = getScheduleEntries(
      [makeLesson({ id: "lesson-4", group_id: " group-1 " })],
      labels
    )

    expect(entry?.url).toBe("/schedule?group=group-1&lesson=lesson-4")
  })

  it("URL-encodes special characters in group_id and id", () => {
    const [entry] = getScheduleEntries(
      [makeLesson({ id: "lesson 1?x=2&y=3", group_id: "group 1/a&b" })],
      labels
    )

    expect(entry?.url).toBe("/schedule?group=group%201%2Fa%26b&lesson=lesson%201%3Fx%3D2%26y%3D3")
  })

  it("orders same-weekday lessons with valid and missing start times", () => {
    const early = makeLesson({ id: "early", start_time: "09:00:00" })
    const late = makeLesson({ id: "late", start_time: "12:00:00" })
    const empty = makeLesson({ id: "empty", start_time: "" })
    const unreadable = makeLesson({ id: "unreadable", start_time: "invalid" })
    const tuesday = makeLesson({ id: "tuesday", weekday: "tuesday", start_time: "08:00:00" })

    expect(getScheduleEntries([early, empty], labels).map((entry) => entry.key)).toEqual([
      "lesson:empty",
      "lesson:early",
    ])
    expect(getScheduleEntries([unreadable, late], labels).map((entry) => entry.key)).toEqual([
      "lesson:unreadable",
      "lesson:late",
    ])
    expect(getScheduleEntries([tuesday, early, late], labels).map((entry) => entry.key)).toEqual([
      "lesson:early",
      "lesson:late",
      "lesson:tuesday",
    ])
  })
})
