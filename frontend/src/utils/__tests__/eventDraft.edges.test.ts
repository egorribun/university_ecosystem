import { describe, expect, it } from "vitest"

import { draftAsShown } from "@/utils/eventDraft"

describe("draftAsShown edge cases", () => {
  it("converts an explicit ends_at instant to wall time in the campus zone", () => {
    const shown = draftAsShown(
      { starts_at: "2035-05-04T09:30:00Z", ends_at: "2035-05-04T11:30:00Z" },
      "Europe/Moscow"
    )

    expect(shown).toEqual({
      starts_at: "2035-05-04T12:30",
      ends_at: "2035-05-04T14:30",
    })
  })

  it("clears instant dates when the campus timezone is unavailable", () => {
    const shown = draftAsShown(
      { starts_at: "2035-05-04T09:30:00Z", ends_at: "2035-05-04T11:30:00Z" },
      null
    )

    expect(shown).toEqual({
      starts_at: "",
      ends_at: "",
    })
  })
})
