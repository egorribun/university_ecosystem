import type { ReactElement } from "react"
import { render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const translation = vi.hoisted(() => ({
  language: "en",
  useTranslation: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: (namespaces: string[]) => {
    translation.useTranslation(namespaces)
    return {
      t: (key: string) => key,
      i18n: { language: translation.language, changeLanguage: () => Promise.resolve() },
    }
  },
}))

import {
  EventQuickView,
  formatEventSchedule,
  hasEventQuickViewContent,
} from "@/components/events/EventQuickView"
import type { CardClipField } from "@/hooks/useCardHoverPreview"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

const STARTS = "2026-01-15T10:00:00.000Z"
const ENDS = "2026-01-15T12:00:00.000Z"
const ZONE = "Europe/Moscow"
// Intl separates range parts with thin and narrow no-break spaces.
const plain = (value: string) => value.replace(/\s+/gu, " ")

const event = {
  startsAt: STARTS,
  endsAt: ENDS,
  speaker: "Prof. Ada Lovelace, Department of Computing",
  location: "Main building, room 305",
  description: "An introductory survey of qubits and gates that continues past the card clamp.",
}

const inCampus = (ui: ReactElement, timeZone: string | null = ZONE) => (
  <CampusTimezoneProvider timeZone={timeZone}>{ui}</CampusTimezoneProvider>
)

beforeEach(() => {
  translation.language = "en"
  // A null campus zone makes the provider request it; keep that request pending.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<never>(() => undefined))
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("formatEventSchedule", () => {
  it.each([
    ["en-US", ENDS, "Thursday, January 15, 2026, 13:00 – 15:00"],
    ["ru-RU", ENDS, "четверг, 15 января 2026 г., 13:00–15:00"],
    [
      "en-US",
      "2026-01-17T15:30:00.000Z",
      "Thursday, January 15, 2026 at 13:00 – Saturday, January 17, 2026 at 18:30",
    ],
    [
      "ru-RU",
      "2026-01-17T15:30:00.000Z",
      "четверг, 15 января 2026 г. в 13:00 – суббота, 17 января 2026 г. в 18:30",
    ],
  ])("formats the full %s range ending %s with weekday and year", (locale, endsAt, expected) => {
    expect(plain(formatEventSchedule(STARTS, endsAt, locale, ZONE))).toBe(expected)
  })

  it.each([
    ["no end", undefined],
    ["an invalid end", "not-a-date"],
    ["an end before the start", "2026-01-15T09:00:00.000Z"],
  ])("formats only the start for %s", (_case, endsAt) => {
    expect(plain(formatEventSchedule(STARTS, endsAt, "en-US", ZONE))).toBe(
      "Thursday, January 15, 2026 at 13:00"
    )
  })

  it("formats nothing without a campus zone or a valid start", () => {
    expect(formatEventSchedule(STARTS, ENDS, "en-US", null)).toBe("")
    expect(formatEventSchedule("", ENDS, "en-US", ZONE)).toBe("")
    expect(formatEventSchedule("not-a-date", ENDS, "en-US", ZONE)).toBe("")
  })

  it("formats midnight as 00:xx with resolved hourCycle h23 in en-US", () => {
    const resolvedHourCycles: Array<string | undefined> = []
    const originalFormatRange = Intl.DateTimeFormat.prototype.formatRange
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "formatRange").mockImplementation(function (
      this: Intl.DateTimeFormat,
      ...args: Parameters<Intl.DateTimeFormat["formatRange"]>
    ) {
      resolvedHourCycles.push(this.resolvedOptions().hourCycle)
      return originalFormatRange.call(this, ...args)
    })
    try {
      expect(
        plain(
          formatEventSchedule("2026-01-15T21:15:00.000Z", "2026-01-15T22:30:00.000Z", "en-US", ZONE)
        )
      ).toBe("Friday, January 16, 2026, 00:15 – 01:30")
      expect(resolvedHourCycles).toEqual(["h23"])
    } finally {
      spy.mockRestore()
    }
    expect(plain(formatEventSchedule("2026-01-15T21:15:00.000Z", undefined, "en-US", ZONE))).toBe(
      "Friday, January 16, 2026 at 00:15"
    )
  })
})

describe("EventQuickView — content beyond the card", () => {
  const renderView = (clipped: readonly CardClipField[], timeZone: string | null = ZONE) =>
    render(inCampus(<EventQuickView {...event} clipped={clipped} />, timeZone))

  it("always shows the full date and time range under the date label", () => {
    renderView([])

    expect(translation.useTranslation).toHaveBeenCalledWith(["events"])
    expect(screen.getByText("events:detail.fields.date").tagName).toBe("DT")
    expect(screen.getByText("Thursday, January 15, 2026, 13:00 – 15:00").tagName).toBe("DD")
  })

  it("leaves out the speaker, location and description the card shows in full", () => {
    renderView([])

    expect(screen.queryByText(event.speaker)).not.toBeInTheDocument()
    expect(screen.queryByText(event.location)).not.toBeInTheDocument()
    expect(screen.queryByText(event.description)).not.toBeInTheDocument()
    expect(screen.queryByText("events:detail.fields.speaker")).not.toBeInTheDocument()
    expect(screen.queryByText("events:detail.fields.location")).not.toBeInTheDocument()
  })

  it("adds the full speaker, location and description where the card truncates them", () => {
    renderView(["speaker", "location", "description"])

    const labels = Array.from(document.querySelectorAll("dt"), (term) => term.textContent)
    expect(labels).toEqual([
      "events:detail.fields.date",
      "events:detail.fields.speaker",
      "events:detail.fields.location",
    ])
    expect(screen.getByText(event.speaker).tagName).toBe("DD")
    expect(screen.getByText(event.location)).toHaveClass("break-words")
    expect(screen.getByText(event.description)).toHaveClass("line-clamp-6")
  })

  it("adds only the fields the card truncates", () => {
    renderView(["location"])

    expect(screen.getByText(event.location)).toBeInTheDocument()
    expect(screen.queryByText(event.speaker)).not.toBeInTheDocument()
    expect(screen.queryByText(event.description)).not.toBeInTheDocument()
  })

  it("skips clipped fields the event does not have", () => {
    render(
      inCampus(
        <EventQuickView startsAt={STARTS} clipped={["speaker", "location", "description"]} />
      )
    )

    expect(Array.from(document.querySelectorAll("dt"), (term) => term.textContent)).toEqual([
      "events:detail.fields.date",
    ])
    expect(document.querySelector("p")).toBeNull()
  })

  it("falls back to the browser zone while the campus zone is unavailable", () => {
    const browserZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    renderView([], null)

    // A failed campus-zone request must not leave the preview without its schedule.
    expect(screen.getByText("events:detail.fields.date").tagName).toBe("DT")
    const schedule = plain(formatEventSchedule(STARTS, ENDS, "en-US", browserZone))
    expect(schedule).not.toBe("")
    expect(screen.getByText(schedule).tagName).toBe("DD")
  })

  it("renders no details list for an invalid start when nothing is clipped", () => {
    const { container } = render(
      inCampus(<EventQuickView {...event} startsAt="not-a-date" clipped={[]} />)
    )

    expect(container.querySelector("dl")).toBeNull()
    expect(container).toHaveTextContent("")
  })

  it("formats the range for the Russian interface", () => {
    translation.language = "ru"
    renderView([])

    expect(screen.getByText("четверг, 15 января 2026 г., 13:00–15:00")).toBeInTheDocument()
  })

  it("repeats nothing the card already shows (title, counters, status, call to action)", () => {
    const { container } = renderView(["speaker", "location", "description"])

    expect(screen.queryByRole("heading")).not.toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(container.querySelector("svg")).toBeNull()
    expect(screen.queryByText(/events:card\.statuses\./u)).not.toBeInTheDocument()
  })
})

describe("hasEventQuickViewContent", () => {
  const empty = { ...event, startsAt: "not-a-date", endsAt: undefined }

  it("has content whenever the schedule can be shown", () => {
    expect(hasEventQuickViewContent({ ...event, clipped: [] }, ZONE)).toBe(true)
  })

  it("has no content without a schedule and without a truncated text", () => {
    expect(hasEventQuickViewContent({ ...event, clipped: [] }, null)).toBe(false)
    expect(hasEventQuickViewContent({ ...empty, clipped: [] }, ZONE)).toBe(false)
    // A clipped field the event does not have adds nothing either.
    expect(
      hasEventQuickViewContent(
        { startsAt: "", clipped: ["speaker", "location", "description", "excerpt"] },
        ZONE
      )
    ).toBe(false)
  })

  it.each(["speaker", "location", "description"] as const)(
    "has content without a schedule when the card truncates the %s",
    (field) => {
      expect(hasEventQuickViewContent({ ...empty, clipped: [field] }, ZONE)).toBe(true)
    }
  )
})
