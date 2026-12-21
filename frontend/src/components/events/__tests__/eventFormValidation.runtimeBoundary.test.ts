import { describe, expect, it } from "vitest"

import { validateEventForm, type EventFormInput } from "@/components/events/eventFormValidation"

const NEW_YORK = "America/New_York"

function createValidInput(): EventFormInput {
  return {
    title: "Tech Talk",
    location: "Hall A",
    starts_at: "2026-01-15T10:00",
    ends_at: "2026-01-15T12:00",
  }
}

describe("validateEventForm runtime boundary", () => {
  it("filters out raw schema type messages when a required date field is undefined at runtime", () => {
    const malformedInput = createValidInput()
    Reflect.set(malformedInput, "starts_at", undefined)

    const result = validateEventForm(malformedInput, { timeZone: NEW_YORK })

    expect(result.valid).toBe(false)
    expect(result.errors).toEqual({})
    expect(result.startsAt).toBeNull()
    expect(result.endsAt).toBe("2026-01-15T17:00:00.000Z")
  })

  it("filters out raw schema type messages when a required text field is non-string at runtime", () => {
    const malformedInput = createValidInput()
    Reflect.set(malformedInput, "title", 123)

    const result = validateEventForm(malformedInput, { timeZone: NEW_YORK })

    expect(result.valid).toBe(false)
    expect(result.errors).toEqual({})
  })
})
