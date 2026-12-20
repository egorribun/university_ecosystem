import { describe, expect, it } from "vitest"
import { isStaleLessonNoteKey } from "../accountLocalData"

describe("accountLocalData edge cases", () => {
  it("flags a v2 note key with a serialized null owner as stale when keepOwner is null", () => {
    expect(isStaleLessonNoteKey('schedule:notes:v2:[null,"lesson-1"]', null)).toBe(true)
  })
})
