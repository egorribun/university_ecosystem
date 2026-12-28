import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const apiMocks = vi.hoisted(() => ({
  patch: vi.fn(),
  uploadEventImage: vi.fn(),
}))

vi.mock("@/api/events", () => ({ uploadEventImage: apiMocks.uploadEventImage }))
vi.mock("@/api/client", () => ({
  default: { patch: apiMocks.patch },
  resetEtagCache: vi.fn(),
  registerSigningKeyAccessor: vi.fn(),
}))

import { EventDetailEditDialog } from "@/components/events/EventDetailEditDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { Event } from "@/types/Event"
import * as eventDateTime from "@/utils/eventDateTime"

const juneEvent: Event = {
  id: "evt-1",
  title: "Summer Workshop",
  title_en: "Summer Workshop",
  description: "Hands-on session",
  description_en: "Hands-on session",
  location: "Hall A",
  location_en: "Hall A",
  event_type: "workshop",
  event_type_en: "workshop",
  starts_at: "2026-06-15T14:00:00.000Z",
  ends_at: "2026-06-15T16:00:00.000Z",
  created_by: "u-1",
  created_at: "2026-05-01T10:00:00.000Z",
  is_active: true,
  speaker: "Dr. Example",
  image_url: "https://example.test/cover.png",
  image_url_optimized: null,
}

// 2026-11-01T05:30:00.000Z is the first 01:30 EDT instant in America/New_York (autumn DST fold).
const foldEvent: Event = {
  ...juneEvent,
  starts_at: "2026-11-01T05:30:00.000Z",
  ends_at: "2026-11-01T08:00:00.000Z",
}

function renderEditDialog(event: Event, open = true) {
  const client = new QueryClient()
  const onClose = vi.fn()
  const onSuccess = vi.fn()
  const onError = vi.fn()

  const buildTree = (nextEvent: Event, nextOpen: boolean) => (
    <QueryClientProvider client={client}>
      <CampusTimezoneProvider timeZone="America/New_York">
        <EventDetailEditDialog
          open={nextOpen}
          onClose={onClose}
          event={nextEvent}
          onSuccess={onSuccess}
          onError={onError}
        />
      </CampusTimezoneProvider>
    </QueryClientProvider>
  )

  const view = render(buildTree(event, open))
  return {
    ...view,
    onClose,
    onSuccess,
    onError,
    rerenderDialog: (nextEvent: Event, nextOpen: boolean) =>
      view.rerender(buildTree(nextEvent, nextOpen)),
  }
}

describe("EventDetailEditDialog date resolution and save guard", () => {
  beforeEach(() => {
    apiMocks.patch.mockReset()
    apiMocks.patch.mockResolvedValue({ data: {} })
    apiMocks.uploadEventImage.mockReset()
    apiMocks.uploadEventImage.mockResolvedValue("")
  })

  it("preserves an ambiguous autumn fold instant when restoring the original campus wall time", async () => {
    renderEditDialog(foldEvent)

    const startInput = screen.getByLabelText("Start")
    expect(startInput).toHaveValue("2026-11-01T01:30")

    // Move away and restore the displayed wall value so validation and save rely on originalTimes.
    fireEvent.change(startInput, { target: { value: "2026-11-01T02:00" } })
    fireEvent.change(startInput, { target: { value: "2026-11-01T01:30" } })
    // A later end makes the save write both instants.
    fireEvent.change(screen.getByLabelText("End"), { target: { value: "2026-11-01T04:00" } })

    const saveButton = screen.getByRole("button", { name: "Save" })
    expect(saveButton).toBeEnabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    fireEvent.click(saveButton)

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
    expect(apiMocks.patch).toHaveBeenCalledWith(
      "/events/evt-1",
      expect.objectContaining({
        starts_at: "2026-11-01T05:30:00.000Z",
        ends_at: "2026-11-01T09:00:00.000Z",
      }),
      { headers: {}, params: { lang: "en" } }
    )
  })

  it("refreshes original time references when event timestamps update before opening", () => {
    const { rerenderDialog } = renderEditDialog(juneEvent, false)

    rerenderDialog(foldEvent, true)

    const startInput = screen.getByLabelText("Start")
    expect(startInput).toHaveValue("2026-11-01T01:30")

    fireEvent.change(startInput, { target: { value: "2026-11-01T02:00" } })
    fireEvent.change(startInput, { target: { value: "2026-11-01T01:30" } })

    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("aborts save when re-resolved dates have non-null instants but an invalid order", () => {
    const { onClose, onSuccess, onError } = renderEditDialog(juneEvent)
    const saveButton = screen.getByRole("button", { name: "Save" })
    expect(saveButton).toBeEnabled()

    const reversedRange = eventDateTime.resolveCampusEventDateRange(
      "2026-06-15T16:00",
      "2026-06-15T14:00",
      "America/New_York"
    )
    expect(reversedRange.valid).toBe(false)
    expect(reversedRange.startsAt).not.toBeNull()
    expect(reversedRange.endsAt).not.toBeNull()

    const resolveSpy = vi
      .spyOn(eventDateTime, "resolveCampusEventDateRange")
      .mockReturnValueOnce(reversedRange)

    try {
      fireEvent.click(saveButton)
      expect(resolveSpy).toHaveBeenCalledTimes(1)
    } finally {
      resolveSpy.mockRestore()
    }

    expect(apiMocks.patch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})
