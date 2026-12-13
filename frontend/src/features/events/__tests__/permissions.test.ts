import { describe, expect, it } from "vitest"
import { canManageEvent } from "../permissions"

describe("canManageEvent", () => {
  it("lets an admin manage any event", () => {
    expect(canManageEvent({ id: "admin-1", role: "admin" }, "teacher-2")).toBe(true)
    expect(canManageEvent({ id: "admin-1", role: "admin" }, undefined)).toBe(true)
  })

  it("lets other users manage only the events they created", () => {
    const teacher = { id: "teacher-1", role: "teacher" }
    expect(canManageEvent(teacher, "teacher-1")).toBe(true)
    expect(canManageEvent(teacher, "teacher-2")).toBe(false)
    expect(canManageEvent({ id: "student-1", role: "student" }, "teacher-1")).toBe(false)
  })

  it("denies a missing user or creator", () => {
    expect(canManageEvent(null, "teacher-1")).toBe(false)
    expect(canManageEvent(undefined, "teacher-1")).toBe(false)
    expect(canManageEvent({ role: "teacher" }, "")).toBe(false)
    expect(canManageEvent({ id: "teacher-1", role: "teacher" }, null)).toBe(false)
  })
})
