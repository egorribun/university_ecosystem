import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { EventDetailHero } from "@/components/events/EventDetailHero"

describe("EventDetailHero lightbox accessibility", () => {
  it("describes the lightbox dialog with the localized event image description", () => {
    const { unmount } = render(<EventDetailHero imageUrl="https://example.test/event-hero.png" />)

    fireEvent.click(screen.getByRole("button", { name: "Zoom image" }))

    const dialog = screen.getByRole("dialog", { name: "Zoom image" })
    expect(dialog).toHaveAccessibleDescription("Event image")

    unmount()
  })
})
