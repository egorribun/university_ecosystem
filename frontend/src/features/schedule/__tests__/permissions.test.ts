import { describe, expect, it } from "vitest"
import { canAddLesson, canManageLesson } from "../permissions"

describe("canAddLesson", () => {
  it("allows admins and teachers only", () => {
    expect(canAddLesson({ role: "admin" })).toBe(true)
    expect(canAddLesson({ role: "teacher" })).toBe(true)
    expect(canAddLesson({ role: "student" })).toBe(false)
    expect(canAddLesson(null)).toBe(false)
    expect(canAddLesson(undefined)).toBe(false)
  })
})

describe("canManageLesson", () => {
  it("lets an admin manage any lesson, including one without a creator", () => {
    expect(canManageLesson({ id: "admin-1", role: "admin" }, "teacher-2")).toBe(true)
    expect(canManageLesson({ id: "admin-1", role: "admin" }, null)).toBe(true)
  })

  it("lets a teacher manage only the lessons they created", () => {
    const teacher = { id: "teacher-1", role: "teacher" }
    expect(canManageLesson(teacher, "teacher-1")).toBe(true)
    expect(canManageLesson(teacher, "teacher-2")).toBe(false)
  })

  it("keeps seeded and legacy lessons admin-only", () => {
    const teacher = { id: "teacher-1", role: "teacher" }
    expect(canManageLesson(teacher, null)).toBe(false)
    expect(canManageLesson(teacher, undefined)).toBe(false)
    expect(canManageLesson(teacher, "")).toBe(false)
    expect(canManageLesson({ role: "teacher" }, "")).toBe(false)
  })

  it("denies students and a missing user even for their own id", () => {
    expect(canManageLesson({ id: "student-1", role: "student" }, "student-1")).toBe(false)
    expect(canManageLesson(null, "teacher-1")).toBe(false)
    expect(canManageLesson(undefined, "teacher-1")).toBe(false)
  })

  it("denies teachers when creatorId is not a non-empty string even if it matches user.id", () => {
    expect(canManageLesson({ id: 42, role: "teacher" }, 42)).toBe(false)
    expect(canManageLesson({ id: undefined, role: "teacher" }, undefined)).toBe(false)
    expect(canManageLesson({ id: "", role: "teacher" }, "")).toBe(false)
  })
})
