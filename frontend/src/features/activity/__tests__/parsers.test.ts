import { describe, expect, it } from "vitest"

import {
  parseAttendanceDaily,
  parseAttendanceRecent,
  parseGradeRecent,
  parseParticipationRecent,
  parseStreakDays,
  toNumber,
} from "../parsers"

describe("activity parsers edge cases", () => {
  it("defaults to zero fallback for non-finite values in toNumber", () => {
    expect(toNumber(undefined)).toBe(0)
    expect(toNumber("invalid")).toBe(0)
    expect(toNumber(Number.NEGATIVE_INFINITY)).toBe(0)
    expect(toNumber(0, 5)).toBe(0)
  })

  it("rejects callable entries, non-string dates, and undefined course keys in attendance records", () => {
    const callableRecord = Object.assign(() => undefined, {
      date: "2026-02-10",
      status: "present",
      course: "Algorithms",
    })

    const parsed = parseAttendanceRecent([
      callableRecord,
      { date: 20260210, status: "present" },
      { date: true, status: "late" },
      { date: "2026-02-11", status: "present", course: "Databases" },
      { date: "2026-02-12", status: "late", course: 123 },
      { date: "2026-02-13", status: "absent" },
    ])

    expect(parsed).toStrictEqual([
      { date: "2026-02-11", status: "present", course: "Databases" },
      { date: "2026-02-12", status: "late" },
      { date: "2026-02-13", status: "absent" },
    ])
    expect(Object.hasOwn(parsed[1]!, "course")).toBe(false)
    expect(Object.hasOwn(parsed[2]!, "course")).toBe(false)
  })

  it("rejects callable entries and omits missing or non-numeric max keys in grade records", () => {
    const callableRecord = Object.assign(() => undefined, {
      course: "Physics",
      score: 5,
      max: 5,
      date: "2026-02-10",
    })

    const parsed = parseGradeRecent([
      callableRecord,
      { course: "Calculus", score: 4.5, max: "5", date: "2026-02-11" },
      { course: "History", score: 3 },
      { course: "Chemistry", score: 4, max: null, date: 42 },
      { course: "Biology", score: 5, max: Number.POSITIVE_INFINITY },
    ])

    expect(parsed).toStrictEqual([
      { course: "Calculus", score: 4.5, max: 5, date: "2026-02-11" },
      { course: "History", score: 3, date: "" },
      { course: "Chemistry", score: 4, date: "" },
      { course: "Biology", score: 5, date: "" },
    ])
    expect(Object.hasOwn(parsed[1]!, "max")).toBe(false)
    expect(Object.hasOwn(parsed[2]!, "max")).toBe(false)
    expect(Object.hasOwn(parsed[3]!, "max")).toBe(false)
  })

  it("rejects callable entries and omits missing or non-string role keys in participation records", () => {
    const callableRecord = Object.assign(() => undefined, {
      title: "Science Fair",
      date: "2026-02-10",
      role: "speaker",
    })

    const parsed = parseParticipationRecent([
      callableRecord,
      { title: "Hackathon", date: "2026-02-11", role: "mentor" },
      { title: "Workshop", date: "2026-02-12", role: 99 },
      { title: "Meetup" },
    ])

    expect(parsed).toStrictEqual([
      { title: "Hackathon", date: "2026-02-11", role: "mentor" },
      { title: "Workshop", date: "2026-02-12" },
      { title: "Meetup", date: "" },
    ])
    expect(Object.hasOwn(parsed[1]!, "role")).toBe(false)
    expect(Object.hasOwn(parsed[2]!, "role")).toBe(false)
  })

  it("validates ISO calendar date boundaries and registration count invariants", () => {
    const boundaryValid = [
      { date: "2024-02-29", registered: 0, total: 1 },
      { date: "2026-03-15", registered: 5, total: 5 },
    ]

    expect(
      parseAttendanceDaily([
        ...boundaryValid,
        { date: " 2026-03-15", registered: 1, total: 2 },
        { date: "x2026-03-15", registered: 1, total: 2 },
        { date: "2026-03-15 ", registered: 1, total: 2 },
        { date: "2026-03-15T00:00:00Z", registered: 1, total: 2 },
        { date: "+010000-01", registered: 1, total: 2 },
        { date: "-000001-01", registered: 1, total: 2 },
        { date: "2026-04-31", registered: 1, total: 2 },
        { date: "2026-03-16", registered: 0, total: 0 },
        { date: "2026-03-17", registered: 6, total: 5 },
        { date: "2026-03-18", registered: -1, total: 5 },
      ])
    ).toStrictEqual(boundaryValid)

    expect(parseStreakDays(-1)).toBeUndefined()
    expect(parseStreakDays(0)).toBe(0)
  })
})
