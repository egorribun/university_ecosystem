import { render } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createOnDemandI18n } from "@/components/__tests__/onDemandI18n"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"

vi.mock("@/utils/eventsTransition", () => ({
  getEventsHeroId: () => null,
  clearEventsHeroId: () => {},
}))

import EventCardHero from "@/components/events/EventCard/EventCardHero"

const createEventsI18n = () =>
  createOnDemandI18n({
    language: "en",
    resources: {
      events: enEvents,
      common: enCommon,
    },
  })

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
    expect(ssrHtml).toContain(`dateTime="${props.startsAt}"`)
    expect(ssrHtml).not.toContain('title=""')
  })
})
