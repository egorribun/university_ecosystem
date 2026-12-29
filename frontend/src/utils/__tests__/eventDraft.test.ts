import { describe, expect, it } from "vitest"

import { draftAsShown, eventFormDraft } from "@/utils/eventDraft"

describe("eventFormDraft", () => {
  it("fills missing and null fields with empty strings", () => {
    expect(eventFormDraft({ description: null })).toEqual({
      title: "",
      title_en: "",
      description: "",
      description_en: "",
      event_type: "",
      event_type_en: "",
      location: "",
      location_en: "",
      starts_at: "",
      ends_at: "",
      speaker: "",
      image_url: "",
      version: undefined,
    })
  })

  it("keeps every populated text field and the edit version", () => {
    expect(
      eventFormDraft({
        title: "Open day",
        title_en: "Open day EN",
        description: "Desc",
        description_en: "Desc EN",
        event_type: "Lecture",
        event_type_en: "Lecture EN",
        location: "Room 1",
        location_en: "Room 1 EN",
        starts_at: "2035-05-04T09:30:00Z",
        ends_at: "2035-05-04T11:30:00Z",
        speaker: "Dr. Orlova",
        image_url: "/poster.png",
        version: "v1",
      })
    ).toEqual({
      title: "Open day",
      title_en: "Open day EN",
      description: "Desc",
      description_en: "Desc EN",
      event_type: "Lecture",
      event_type_en: "Lecture EN",
      location: "Room 1",
      location_en: "Room 1 EN",
      starts_at: "2035-05-04T09:30:00Z",
      ends_at: "2035-05-04T11:30:00Z",
      speaker: "Dr. Orlova",
      image_url: "/poster.png",
      version: "v1",
    })
  })
})

describe("draftAsShown", () => {
  it("shows both instants as wall time in the campus zone", () => {
    const shown = draftAsShown(
      { starts_at: "2035-05-04T09:30:00Z", ends_at: "2035-05-04T11:30", title: "Open day" },
      "Europe/Moscow"
    )

    expect(shown).toEqual({
      starts_at: "2035-05-04T12:30",
      ends_at: "2035-05-04T11:30",
      title: "Open day",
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
