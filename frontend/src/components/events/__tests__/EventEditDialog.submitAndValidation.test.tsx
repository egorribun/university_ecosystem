import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { EventEditDialog } from "@/components/events/EventEditDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { EventEditDraft } from "@/types/Event"

const baseDraft: EventEditDraft = {
  id: "evt-1",
  title: "Workshop",
  title_en: "Workshop",
  description: "Session description",
  description_en: "Session description",
  event_type: "Seminar",
  event_type_en: "Seminar",
  location: "Main Building",
  location_en: "Main Building",
  starts_at: "2026-06-15T14:00",
  ends_at: "2026-06-15T16:00",
  speaker: "Dr. Example",
  image_url: "https://example.test/event.png",
}

function renderEditDialog(draftOverrides: Partial<EventEditDraft> = {}, onSave = vi.fn()) {
  const onClose = vi.fn()
  const setDraft = vi.fn()
  const setNewImage = vi.fn()
  const currentDraft = { ...baseDraft, ...draftOverrides }

  render(
    <CampusTimezoneProvider timeZone="America/New_York">
      <EventEditDialog
        open
        onClose={onClose}
        draft={currentDraft}
        openedDraft={currentDraft}
        setDraft={setDraft}
        onSave={onSave}
        loading={false}
        imageLoading={false}
        newImage={null}
        setNewImage={setNewImage}
        previewUrl={null}
      />
    </CampusTimezoneProvider>
  )

  return { onSave, onClose, setDraft, setNewImage }
}

describe("EventEditDialog submission and missing-date validation", () => {
  it("treats omitted starts_at as a deferred required error rather than malformed input", () => {
    renderEditDialog({ starts_at: undefined, ends_at: "2026-06-15T16:00" })

    const startInput = screen.getByLabelText("Start")
    expect(startInput).toHaveAttribute("aria-invalid", "false")
    expect(screen.queryByText("Enter a valid date and time")).not.toBeInTheDocument()

    fireEvent.blur(startInput)

    expect(startInput).toHaveAttribute("aria-invalid", "true")
    expect(startInput).toHaveAccessibleDescription("Start time is required")
  })

  it("treats omitted ends_at as a deferred required error rather than malformed input", () => {
    renderEditDialog({ starts_at: "2026-06-15T14:00", ends_at: undefined })

    const endInput = screen.getByLabelText("End")
    expect(endInput).toHaveAttribute("aria-invalid", "false")
    expect(screen.queryByText("Enter a valid date and time")).not.toBeInTheDocument()

    fireEvent.blur(endInput)

    expect(endInput).toHaveAttribute("aria-invalid", "true")
    expect(endInput).toHaveAccessibleDescription("End time is required")
  })

  it("prevents native form submission when saving", () => {
    const onSave = vi.fn()
    renderEditDialog({}, onSave)

    const form = screen.getByRole("button", { name: "Save" }).closest("form")
    if (!form) throw new Error("Expected Save button inside form")

    const submitEvent = createEvent.submit(form)
    fireEvent(form, submitEvent)

    expect(submitEvent.defaultPrevented).toBe(true)
    expect(onSave).toHaveBeenCalledTimes(1)
  })
})
