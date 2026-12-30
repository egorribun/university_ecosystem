import { createElement } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const { formatDateMock, useTranslationMock, translationMock, language } = vi.hoisted(() => {
  const translationMock = vi.fn((key: string) => key)
  const language = { current: "en" }
  return {
    formatDateMock: vi.fn((value: string) => `formatted:${value}`),
    useTranslationMock: vi.fn(() => ({
      t: translationMock,
      i18n: {
        get language() {
          return language.current
        },
        changeLanguage: () => Promise.resolve(),
      },
    })),
    translationMock,
    language,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
    ...props
  }: {
    children?: unknown
    to?: string
    params?: unknown
    [key: string]: unknown
  }) => {
    void params
    return createElement(
      "a",
      { href: to ?? "#", "data-params": JSON.stringify(params), ...props },
      children as never
    )
  },
}))

vi.mock("@/utils/date", () => ({
  formatDate: formatDateMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "Europe/Istanbul",
}))

import EventCardContent from "@/components/events/EventCard/EventCardContent"

const baseProps = {
  id: "event-1",
  title: "Campus lecture",
  startsAt: "2026-08-04T10:00:00.000Z",
  participantCount: 12,
  isRegistered: false,
  isEnded: false,
}

describe("EventCardContent closure", () => {
  it("renders all optional event metadata and the open status", () => {
    render(
      <EventCardContent
        {...baseProps}
        speaker="Dr. Ada Lovelace"
        endsAt="2026-08-04T12:00:00.000Z"
        location="Main hall"
        description="A practical lecture"
      />
    )

    const title = screen.getByRole("link", { name: "Campus lecture" })
    expect(title).toHaveAttribute("href", "/events/$id")
    expect(title).toHaveAttribute("data-params", '{"id":"event-1"}')
    // The title link is the card's keyboard stop (and hover-preview trigger).
    expect(title).not.toHaveAttribute("tabindex")
    expect(title).toHaveClass("before:absolute", "before:inset-0", "outline-none")
    // The clamped heading would clip a ring on the link; the card draws it instead.
    expect(title.className).not.toMatch(/focus-visible:ring/u)
    expect(screen.getByRole("heading", { level: 3 })).toHaveAttribute("id", "event-title-event-1")
    expect(screen.getByText("Dr. Ada Lovelace")).toBeInTheDocument()
    expect(screen.getByText("Main hall")).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3 })).toContainElement(
      screen.getByRole("link", { name: "Campus lecture" })
    )
    expect(document.querySelector("#event-location-event-1")).toHaveTextContent("Main hall")
    expect(screen.getByText("A practical lecture")).toBeInTheDocument()
    expect(
      screen.getByText("formatted:2026-08-04T10:00:00.000Z — formatted:2026-08-04T12:00:00.000Z")
    ).toBeInTheDocument()
    expect(screen.getByText("events:card.statuses.open")).toBeInTheDocument()
    expect(
      screen.getByText("formatted:2026-08-04T10:00:00.000Z — formatted:2026-08-04T12:00:00.000Z")
        .parentElement
    ).toHaveClass("text-xs")
    expect(useTranslationMock).toHaveBeenCalledWith(["events"])
    expect(formatDateMock).toHaveBeenCalledWith(
      baseProps.startsAt,
      expect.objectContaining({
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone: "Europe/Istanbul",
      }),
      "en-US"
    )
    expect(formatDateMock).not.toHaveBeenCalledWith(
      baseProps.startsAt,
      expect.objectContaining({ hour12: expect.any(Boolean) }),
      "en-US"
    )
    expect(translationMock).toHaveBeenCalledWith("events:card.statuses.open")
  })

  it("renders registered and ended states with optional metadata omitted", () => {
    const { container, rerender } = render(
      <EventCardContent {...baseProps} isRegistered hoveringDisabled />
    )

    expect(screen.getByText("events:card.statuses.registered")).toBeInTheDocument()
    expect(screen.queryByText("Dr. Ada Lovelace")).not.toBeInTheDocument()
    expect(container.querySelectorAll("svg")).toHaveLength(2)
    expect(container.querySelector(".events-card-preview")).not.toBeInTheDocument()

    rerender(<EventCardContent {...baseProps} isEnded hoveringDisabled />)
    expect(screen.getByText("events:card.statuses.ended")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Campus lecture" })).not.toHaveClass(
      "group-hover:text-brand"
    )
    expect(screen.getByText("events:card.statuses.ended")).toHaveClass("text-(--text-secondary)")
  })

  it("keeps the hover affordance enabled when editing is not active", () => {
    render(<EventCardContent {...baseProps} hoveringDisabled={false} />)

    expect(screen.getByRole("link", { name: "Campus lecture" })).toHaveClass(
      "group-hover:text-brand",
      "transition-colors",
      "duration-fast"
    )
  })

  it("renders no metadata rows for empty optional values and keeps date formatting exact", () => {
    const { container } = render(
      <EventCardContent {...baseProps} speaker="" endsAt={undefined} location="" description="" />
    )

    expect(container.querySelectorAll("svg")).toHaveLength(2)
    expect(container.querySelector(".events-card-preview")).not.toBeInTheDocument()
    expect(container.querySelector('[id="event-location-event-1"]')).not.toBeInTheDocument()
    expect(screen.getByText("formatted:2026-08-04T10:00:00.000Z")).toBeInTheDocument()
  })

  it.each([
    ["open", false, false, "text-brand"],
    ["registered", true, false, "text-success-text"],
    ["ended", false, true, "text-(--text-secondary)"],
  ] as const)(
    "uses the %s status branch with its semantic class",
    (_label, isRegistered, isEnded, className) => {
      render(<EventCardContent {...baseProps} isRegistered={isRegistered} isEnded={isEnded} />)

      const status = screen.getByText(`events:card.statuses.${_label}`)
      expect(status).toHaveClass(className)
    }
  )

  it("wires the hover-preview trigger to the title link and marks the clamped texts", () => {
    const ref = vi.fn()
    const onFocus = vi.fn()
    render(
      <EventCardContent
        {...baseProps}
        speaker="Dr. Ada Lovelace"
        location="Main hall"
        description="A practical lecture"
        previewTrigger={{ ref, onFocus, "aria-describedby": "preview-1" }}
      />
    )

    const link = screen.getByRole("link", { name: "Campus lecture" })
    expect(ref).toHaveBeenCalledWith(link)
    expect(link).toHaveAttribute("aria-describedby", "preview-1")
    fireEvent.focus(link)
    expect(onFocus).toHaveBeenCalledOnce()
    expect(screen.getByText("Dr. Ada Lovelace")).toHaveAttribute("data-card-clip", "speaker")
    expect(screen.getByText("Dr. Ada Lovelace")).toHaveClass("truncate")
    expect(screen.getByText("Main hall")).toHaveAttribute("data-card-clip", "location")
    expect(screen.getByText("Main hall")).toHaveClass("truncate")
    expect(screen.getByText("A practical lecture")).toHaveAttribute("data-card-clip", "description")
    expect(screen.getByText("A practical lecture")).toHaveClass("line-clamp-2")
  })

  it("formats campus dates with the Russian locale when selected", () => {
    const previousLanguage = language.current
    language.current = "ru"
    formatDateMock.mockClear()
    try {
      render(<EventCardContent {...baseProps} />)
      expect(formatDateMock).toHaveBeenCalledWith(baseProps.startsAt, expect.any(Object), "ru-RU")
    } finally {
      language.current = previousLanguage
    }
  })
})
