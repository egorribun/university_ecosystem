import { afterEach, describe, expect, it } from "vitest"

import {
  clearAccountLocalStorage,
  isStaleLessonNoteKey,
  recentSearchesKey,
} from "../accountLocalData"

afterEach(() => {
  localStorage.clear()
})

describe("accountLocalData edge cases", () => {
  it("removes stale account keys while leaving unrelated localStorage entries intact", () => {
    const staleKey = recentSearchesKey("account-a")
    localStorage.setItem("theme", "dark")
    localStorage.setItem(staleKey, "[]")

    clearAccountLocalStorage(null)

    expect(localStorage.getItem(staleKey)).toBeNull()
    expect(localStorage.getItem("theme")).toBe("dark")
  })

  it("flags a v2 note key with a serialized null owner as stale when keepOwner is null", () => {
    expect(isStaleLessonNoteKey('schedule:notes:v2:[null,"lesson-1"]', null)).toBe(true)
  })
})
