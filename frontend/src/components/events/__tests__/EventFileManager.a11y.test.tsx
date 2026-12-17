import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { EventFileManager } from "@/components/events/EventFileManager"
import type { Event } from "@/types/Event"

const baseEvent: Event = {
  id: "evt-1",
  title: "Architecture Workshop",
  title_en: "Architecture Workshop",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  created_by: "admin-1",
  created_at: "2026-05-01T10:00:00Z",
  is_active: true,
  image_url_optimized: null,
  files: [],
}

describe("EventFileManager accessibility", () => {
  it("exposes the localized pick-file accessible label on the file input", () => {
    render(
      <EventFileManager
        event={baseEvent}
        canEdit
        onUpdate={vi.fn(() => Promise.resolve())}
        onError={vi.fn()}
        onSuccess={vi.fn()}
      />
    )

    const fileInput = screen.getByLabelText("Choose file")
    expect(fileInput).toHaveAttribute("type", "file")
    expect(fileInput).toHaveAttribute("name", "file")
  })
})
