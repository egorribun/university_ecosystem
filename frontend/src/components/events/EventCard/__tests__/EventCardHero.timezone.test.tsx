import { render } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"

vi.mock("@/utils/eventsTransition", () => ({
  getEventsHeroId: () => null,
  clearEventsHeroId: () => {},
}))

import EventCardHero from "@/components/events/EventCard/EventCardHero"

const createEventsI18n = () =>
  createLazyI18n(
    {
      events: enEvents,
      common: enCommon,
    },
    { defaultNS: "common" }
  )

describe("EventCardHero campus timezone boundary", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("omits the formatted date tooltip and SSR date text when the campus timezone is unavailable", () => {
    const i18n = createEventsI18n()
    const props = {
      id: "evt-no-tz",
      title: "Orientation",
      startsAt: "2026-09-01T10:00:00.000Z",
    }

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone={null}>
          <EventCardHero {...props} />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )

    const time = container.querySelector("time")
    expect(time).not.toBeNull()
    expect(time).toHaveAttribute("dateTime", props.startsAt)
    expect(time).not.toHaveAttribute("title")

    const ssrHtml = renderToString(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone={null}>
          <EventCardHero {...props} />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )
    const ssrDoc = new DOMParser().parseFromString(ssrHtml, "text/html")
    const ssrTime = ssrDoc.querySelector("time")
    expect(ssrTime).not.toBeNull()
    expect(ssrTime?.getAttribute("datetime")).toBe(props.startsAt)
    expect(ssrTime?.hasAttribute("title")).toBe(false)
    expect(ssrTime?.textContent).toBe("")
  })

  it("renders the campus-formatted SSR date text and tooltip when a campus timezone is available", async () => {
    const i18n = createEventsI18n()
    await i18n.loadNamespaces(["events", "common"])
    const props = {
      id: "evt-msk-tz",
      title: "Orientation",
      startsAt: "2026-09-01T10:00:00.000Z",
      timeStatus: "live" as const,
    }

    const ssrHtml = renderToString(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="Europe/Moscow">
          <EventCardHero {...props} />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )
    const ssrDoc = new DOMParser().parseFromString(ssrHtml, "text/html")
    const ssrTime = ssrDoc.querySelector("time")
    expect(ssrTime).not.toBeNull()
    expect(ssrTime?.getAttribute("datetime")).toBe(props.startsAt)
    expect(ssrTime?.getAttribute("title")).toContain("13:00")
    expect(ssrTime?.textContent).toContain("13:00")
    expect(ssrDoc.body.textContent).toContain(enEvents.card.statuses.live)
  })
})
