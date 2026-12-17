import { cleanup, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "Europe/Istanbul",
}))

import { RelatedEvents } from "@/components/events/RelatedEvents"
import i18n from "@/i18n/config"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import type { Event } from "@/types/Event"

const baseEvent: Event = {
  id: "related-evt-1",
  title: "Воркшоп по архитектуре",
  title_en: "Architecture Workshop",
  event_type: "workshop",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  created_by: "user-1",
  created_at: "2026-05-01T10:00:00Z",
  is_active: true,
  image_url: null,
  image_url_optimized: null,
}

const extraRoutes = [{ path: "/events/$id", Component: () => <div>Event detail</div> }]

describe("RelatedEvents date formatting", () => {
  afterEach(async () => {
    cleanup()
    window.localStorage.removeItem("ue:language")
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
    await i18n.changeLanguage("en")
  })

  it("formats the event date using Russian month abbreviations when Russian is active", async () => {
    window.localStorage.setItem("ue:language", "ru")
    window.__UE_SELECTED_LANG__ = "ru"
    await i18n.changeLanguage("ru")

    await renderWithRouter({
      ui: () => <RelatedEvents items={[baseEvent]} />,
      extraRoutes,
      authProvider: false,
    })

    expect(
      screen.getByRole("heading", { level: 3, name: "Воркшоп по архитектуре" })
    ).toBeInTheDocument()
    expect(screen.getByText(/15\s+июн/u)).toBeInTheDocument()
  })

  it("omits the date label instead of rendering an epoch date when starts_at is null", async () => {
    const nullStartEvent: Event = {
      ...baseEvent,
      id: "related-evt-null-start",
      title_en: "Unscheduled Workshop",
    }
    Reflect.set(nullStartEvent, "starts_at", null)

    await renderWithRouter({
      ui: () => <RelatedEvents items={[nullStartEvent]} />,
      extraRoutes,
      authProvider: false,
    })

    expect(
      screen.getByRole("heading", { level: 3, name: "Unscheduled Workshop" })
    ).toBeInTheDocument()
    expect(screen.queryByText(/Jan 1/u)).not.toBeInTheDocument()
  })
})
