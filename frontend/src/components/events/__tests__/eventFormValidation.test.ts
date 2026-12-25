import { describe, expect, it } from "vitest"
import * as v from "valibot"

import {
  createEventFormSchema,
  isRequiredFieldError,
  normalizeLocalizedValue,
  validateEventForm,
  type EventFormInput,
} from "@/components/events/eventFormValidation"

const NEW_YORK = "America/New_York"

const valid: EventFormInput = {
  title: "Tech Talk",
  location: "Hall A",
  starts_at: "2026-01-15T10:00",
  ends_at: "2026-01-15T12:00",
}

describe("event form validation", () => {
  it("accepts a complete form and resolves campus wall times to instants", () => {
    expect(validateEventForm(valid, { timeZone: NEW_YORK })).toEqual({
      errors: {},
      valid: true,
      startsAt: "2026-01-15T15:00:00.000Z",
      endsAt: "2026-01-15T17:00:00.000Z",
    })
  })

  it("reports every missing required field with its own message", () => {
    const result = validateEventForm(
      { title: "  ", location: "", starts_at: "", ends_at: "" },
      { timeZone: NEW_YORK }
    )
    expect(result.valid).toBe(false)
    expect(result.errors).toEqual({
      title: "events:form.errors.titleRequired",
      location: "events:form.errors.locationRequired",
      starts_at: "events:form.errors.startRequired",
      ends_at: "events:form.errors.endRequired",
    })
    expect(result.startsAt).toBeNull()
    expect(result.endsAt).toBeNull()
  })

  it.each([
    [
      "an end before the start",
      { starts_at: "2026-01-15T12:00", ends_at: "2026-01-15T10:00" },
      { ends_at: "events:form.errors.endsBeforeStarts" },
    ],
    [
      "an end equal to the start",
      { starts_at: "2026-01-15T10:00", ends_at: "2026-01-15T10:00" },
      { ends_at: "events:form.errors.endsBeforeStarts" },
    ],
    [
      "a start skipped by the spring clock change",
      { starts_at: "2026-03-08T02:30", ends_at: "2026-03-08T04:00" },
      { starts_at: "events:form.errors.nonexistentCampusTime" },
    ],
    [
      "an end repeated by the autumn clock change",
      { starts_at: "2026-11-01T00:30", ends_at: "2026-11-01T01:30" },
      { ends_at: "events:form.errors.ambiguousCampusTime" },
    ],
    [
      "a malformed date",
      { starts_at: "2026-13-45T10:00", ends_at: "2026-01-15T12:00" },
      { starts_at: "events:form.errors.invalidDateTime" },
    ],
  ] as const)("rejects %s", (_name, dates, errors) => {
    const result = validateEventForm({ ...valid, ...dates }, { timeZone: NEW_YORK })
    expect(result.valid).toBe(false)
    expect(result.errors).toEqual(errors)
  })

  it("reports an unavailable campus timezone on both dates", () => {
    expect(validateEventForm(valid, { timeZone: null }).errors).toEqual({
      starts_at: "events:form.errors.campusTimezoneUnavailable",
      ends_at: "events:form.errors.campusTimezoneUnavailable",
    })
  })

  it("keeps an untouched saved instant exactly", () => {
    const originals = {
      startsAt: "2026-06-15T14:00:45.000Z",
      endsAt: "2026-06-15T16:00:45.000Z",
    }
    const result = validateEventForm(
      { ...valid, starts_at: "2026-06-15T10:00", ends_at: "2026-06-15T12:00" },
      { timeZone: NEW_YORK, originals }
    )
    expect(result).toMatchObject({
      valid: true,
      startsAt: originals.startsAt,
      endsAt: originals.endsAt,
    })
  })

  it("exposes the issues through the Valibot schema paths", () => {
    const result = v.safeParse(createEventFormSchema({ timeZone: NEW_YORK }), {
      ...valid,
      title: "",
      ends_at: "2026-01-15T09:00",
    })
    expect(result.success).toBe(false)
    expect(result.issues?.map((issue) => [v.getDotPath(issue), issue.message])).toEqual([
      ["title", "events:form.errors.titleRequired"],
      ["ends_at", "events:form.errors.endsBeforeStarts"],
    ])
  })

  it("separates the wait-for-blur required errors from the immediate ones", () => {
    expect(isRequiredFieldError("events:form.errors.titleRequired")).toBe(true)
    expect(isRequiredFieldError("events:form.errors.locationRequired")).toBe(true)
    expect(isRequiredFieldError("events:form.errors.startRequired")).toBe(true)
    expect(isRequiredFieldError("events:form.errors.endRequired")).toBe(true)
    expect(isRequiredFieldError("events:form.errors.endsBeforeStarts")).toBe(false)
    expect(isRequiredFieldError("events:form.errors.campusTimezoneUnavailable")).toBe(false)
  })

  it("resolves a localized required value against its other language", () => {
    expect(normalizeLocalizedValue("  Primary  ", "Fallback")).toBe("Primary")
    expect(normalizeLocalizedValue("   ", "  Fallback  ")).toBe("Fallback")
    expect(normalizeLocalizedValue(undefined, null)).toBe("")
  })

  it("names no field error for a value of the wrong type", () => {
    const result = validateEventForm(
      { ...valid, title: 7 as unknown as string },
      { timeZone: NEW_YORK }
    )
    expect(result.valid).toBe(false)
    expect(result.errors).toEqual({})
  })
})
