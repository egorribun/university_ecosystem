import { describe, expect, it } from "vitest"

import * as eventTypes from "@/features/events/types"

describe("event form state", () => {
  it("provides the complete initial event-form state", () => {
    expect(eventTypes.initialEventFormState).toEqual({
      title: "",
      description: "",
      title_en: "",
      description_en: "",
      event_type: "",
      event_type_en: "",
      location: "",
      location_en: "",
      speaker: "",
      starts_at: "",
      ends_at: "",
    })
  })
})
