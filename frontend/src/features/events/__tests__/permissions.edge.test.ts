import { describe, expect, it } from "vitest"
import { canManageEvent } from "../permissions"

describe("canManageEvent edge cases", () => {
  it("denies non-admin viewers when both viewer id and creator id are empty strings", () => {
    expect(canManageEvent({ id: "", role: "teacher" }, "")).toBe(false)
    expect(canManageEvent({ id: "", role: "student" }, "")).toBe(false)
  })

  it("denies non-admin viewers when creator id is not a string even if equal to viewer id", () => {
    const sharedObject = { key: "creator" }
    expect(canManageEvent({ id: 42, role: "teacher" }, 42)).toBe(false)
    expect(canManageEvent({ role: "teacher" }, undefined)).toBe(false)
    expect(canManageEvent({ id: undefined, role: "student" }, undefined)).toBe(false)
    expect(canManageEvent({ id: null, role: "teacher" }, null)).toBe(false)
    expect(canManageEvent({ id: true, role: "teacher" }, true)).toBe(false)
    expect(canManageEvent({ id: sharedObject, role: "teacher" }, sharedObject)).toBe(false)
  })

  it("still grants admin access when creator id is empty or non-string", () => {
    expect(canManageEvent({ id: "", role: "admin" }, "")).toBe(true)
    expect(canManageEvent({ id: "admin-1", role: "admin" }, null)).toBe(true)
    expect(canManageEvent({ id: "admin-1", role: "admin" }, 0)).toBe(true)
  })

  it("grants non-admin access only when creator id is a matching non-empty string", () => {
    expect(canManageEvent({ id: "user-7", role: "student" }, "user-7")).toBe(true)
    expect(canManageEvent({ id: "user-7", role: "student" }, "user-8")).toBe(false)
  })
})
