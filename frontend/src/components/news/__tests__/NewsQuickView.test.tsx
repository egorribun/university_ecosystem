import type { ReactElement } from "react"
import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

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

import { NewsQuickView, hasNewsQuickViewContent } from "@/components/news/NewsQuickView"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

const CREATED_AT = "2026-01-15T10:00:00.000Z"
const LEAD =
  "Расширенный лид статьи: подробности, которые не помещаются в две строки карточки новости."

const inCampus = (ui: ReactElement) => (
  <CampusTimezoneProvider timeZone="Europe/Moscow">{ui}</CampusTimezoneProvider>
)

beforeEach(() => {
  translation.language = "en"
})

describe("NewsQuickView — content beyond the card", () => {
  it("shows the exact publication date and time the card only shows as a relative badge", () => {
    render(inCampus(<NewsQuickView createdAt={CREATED_AT} lead={LEAD} showLead={false} />))

    expect(translation.useTranslation).toHaveBeenCalledWith(["news"])
    expect(screen.getByText("news:meta.published").tagName).toBe("DT")
    // The English version reads the 24-hour clock too (owner decision 174).
    const published = screen.getByText("January 15, 2026 at 13:00")
    expect(published.tagName).toBe("TIME")
    expect(published).toHaveAttribute("dateTime", CREATED_AT)
  })

  it("formats the publication date for the Russian interface in the campus zone", () => {
    translation.language = "ru"
    render(inCampus(<NewsQuickView createdAt={CREATED_AT} lead={LEAD} showLead={false} />))

    expect(screen.getByText("15 января 2026 г. в 13:00")).toBeInTheDocument()
  })

  it("adds the longer lead only when the card clamps or hides its excerpt", () => {
    const { rerender } = render(
      inCampus(<NewsQuickView createdAt={CREATED_AT} lead={LEAD} showLead />)
    )
    expect(screen.getByText(LEAD)).toHaveClass("line-clamp-6")

    rerender(inCampus(<NewsQuickView createdAt={CREATED_AT} lead={LEAD} showLead={false} />))
    expect(screen.queryByText(LEAD)).not.toBeInTheDocument()
  })

  it("skips an empty lead and a missing publication date", () => {
    const { container } = render(inCampus(<NewsQuickView createdAt="" lead="" showLead />))

    expect(container.querySelector("dl")).toBeNull()
    expect(container.querySelector("p")).toBeNull()
  })

  it("repeats nothing the card already shows (title, counters, category, call to action)", () => {
    const { container } = render(
      inCampus(<NewsQuickView createdAt={CREATED_AT} lead={LEAD} showLead />)
    )

    expect(screen.queryByRole("heading")).not.toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(container.querySelector("svg")).toBeNull()
    expect(screen.queryByText(/news:categories\./u)).not.toBeInTheDocument()
  })
})

describe("hasNewsQuickViewContent", () => {
  it("has content whenever the publication time can be shown", () => {
    expect(
      hasNewsQuickViewContent({ createdAt: CREATED_AT, lead: "", showLead: false }, "UTC")
    ).toBe(true)
  })

  it("has content without a publication time only when the card clamps a lead", () => {
    expect(hasNewsQuickViewContent({ createdAt: "", lead: LEAD, showLead: true }, "UTC")).toBe(true)
    expect(
      hasNewsQuickViewContent({ createdAt: CREATED_AT, lead: LEAD, showLead: true }, null)
    ).toBe(true)
  })

  it("has no content without a publication time and without a clamped lead", () => {
    expect(hasNewsQuickViewContent({ createdAt: "", lead: LEAD, showLead: false }, "UTC")).toBe(
      false
    )
    expect(hasNewsQuickViewContent({ createdAt: "", lead: "", showLead: true }, "UTC")).toBe(false)
    expect(
      hasNewsQuickViewContent({ createdAt: CREATED_AT, lead: LEAD, showLead: false }, null)
    ).toBe(false)
  })
})
