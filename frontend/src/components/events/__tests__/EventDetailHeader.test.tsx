import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const { useTranslationMock, translationMock, language } = vi.hoisted(() => {
  const translationMock = vi.fn((key: string) => key)
  const language = { current: "en" }
  return {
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

const { formatDateMock } = vi.hoisted(() => ({
  formatDateMock: vi.fn((value: string) => `formatted:${value}`),
}))

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))

vi.mock("@/utils/date", () => ({
  formatDate: formatDateMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "Europe/Istanbul",
}))

import { EventDetailHeader } from "@/components/events/EventDetailHeader"

const baseProps = {
  title: "AI Research Symposium 2026",
  eventType: "conference",
  participantCount: 248,
  startsAt: "2026-06-15T14:00:00Z",
  endsAt: "2026-06-15T18:00:00Z",
  location: "Main Auditorium",
  speaker: "Prof. A. Ivanova",
  isRegistered: false,
  isEnded: false,
  isAdmin: false,
  canManage: false,
  registering: false,
  onShare: vi.fn(),
  onRegister: vi.fn(),
  onUnregister: vi.fn(),
  onEditOpen: vi.fn(),
  onDeleteOpen: vi.fn(),
}

describe("EventDetailHeader", () => {
  it("shows the full location and speaker instead of truncating them", () => {
    const location = "Main building, room 1234, third floor, east wing next to the library"
    const speaker = "Professor Konstantinopolsky Alexander Vladimirovich"
    render(<EventDetailHeader {...baseProps} location={location} speaker={speaker} />)

    for (const text of [location, speaker]) {
      const value = screen.getByText(text)
      expect(value).not.toHaveClass("truncate")
      expect(value.className).not.toMatch(/max-w-/)
      expect(value).toHaveClass("break-words")
    }
  })

  it("renders title, meta pills, share and register actions", () => {
    const { container } = render(<EventDetailHeader {...baseProps} />)
    expect(screen.getByRole("heading", { level: 1, name: baseProps.title })).toBeInTheDocument()
    expect(screen.getByText("events:card.participants")).toBeInTheDocument()
    expect(screen.getByText("Main Auditorium")).toBeInTheDocument()
    expect(screen.getByText("Prof. A. Ivanova")).toBeInTheDocument()
    const shareButton = screen.getByRole("button", { name: "events:detail.actions.share" })
    expect(shareButton).toBeInTheDocument()
    expect(shareButton).toHaveTextContent("events:detail.actions.share")
    expect(screen.getByRole("button", { name: "events:card.actions.register" })).toBeInTheDocument()
    const date = container.querySelector("time")
    expect(date).toHaveAttribute("dateTime", "2026-06-15T14:00:00.000Z")
    expect(date).toHaveTextContent(
      "formatted:2026-06-15T14:00:00Z — formatted:2026-06-15T18:00:00Z"
    )
    expect(formatDateMock).toHaveBeenCalledWith(
      baseProps.startsAt,
      expect.objectContaining({
        day: "numeric",
        month: "short",
        year: "numeric",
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
    expect(screen.getByRole("button", { name: "events:detail.actions.share" })).toHaveAttribute(
      "aria-label",
      "events:detail.actions.share"
    )
    expect(useTranslationMock).toHaveBeenCalledWith(["events", "common"])
    expect(translationMock).toHaveBeenCalledWith("events:card.participants", { count: 248 })
  })

  it("shows unregister when the user is registered", () => {
    render(<EventDetailHeader {...baseProps} isRegistered />)
    expect(
      screen.getByRole("button", { name: "events:card.actions.unregister" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
  })

  it("offers the check-in ticket only while registered for an open event", async () => {
    const user = userEvent.setup()
    const onTicketOpen = vi.fn()
    const { rerender } = render(
      <EventDetailHeader {...baseProps} isRegistered onTicketOpen={onTicketOpen} />
    )
    await user.click(screen.getByRole("button", { name: "events:ticket.open" }))
    expect(onTicketOpen).toHaveBeenCalledOnce()

    for (const props of [
      { isRegistered: false },
      { isRegistered: true, isEnded: true },
      { isRegistered: true, isEnded: true, registrationClosed: false },
    ]) {
      rerender(<EventDetailHeader {...baseProps} {...props} onTicketOpen={onTicketOpen} />)
      expect(screen.queryByRole("button", { name: "events:ticket.open" })).not.toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: "events:card.actions.unregister" })
      ).not.toBeInTheDocument()
    }

    rerender(<EventDetailHeader {...baseProps} isRegistered />)
    expect(screen.queryByRole("button", { name: "events:ticket.open" })).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "events:card.actions.unregister" })
    ).toBeInTheDocument()
  })

  it.each([false, true])(
    "shows ticket and unregister for registered staff when canManage is %s",
    async (canManage) => {
      const user = userEvent.setup()
      const onTicketOpen = vi.fn()
      const onUnregister = vi.fn()
      render(
        <EventDetailHeader
          {...baseProps}
          isRegistered
          isAdmin
          canManage={canManage}
          onTicketOpen={onTicketOpen}
          onUnregister={onUnregister}
        />
      )

      const ticketButton = screen.getByRole("button", { name: "events:ticket.open" })
      const unregisterButton = screen.getByRole("button", {
        name: "events:card.actions.unregister",
      })
      expect(
        screen.queryByRole("button", { name: "events:card.actions.register" })
      ).not.toBeInTheDocument()

      await user.click(ticketButton)
      await user.click(unregisterButton)
      expect(onTicketOpen).toHaveBeenCalledTimes(1)
      expect(onUnregister).toHaveBeenCalledTimes(1)

      ticketButton.focus()
      await user.keyboard("{Enter}")
      await user.keyboard(" ")
      expect(onTicketOpen).toHaveBeenCalledTimes(3)

      unregisterButton.focus()
      await user.keyboard("{Enter}")
      await user.keyboard(" ")
      expect(onUnregister).toHaveBeenCalledTimes(3)
    }
  )

  it("keeps register hidden for unregistered staff", () => {
    render(<EventDetailHeader {...baseProps} isRegistered={false} isAdmin onTicketOpen={vi.fn()} />)
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "events:card.actions.unregister" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "events:ticket.open" })).not.toBeInTheDocument()
  })

  it("hides ticket and unregister for registered staff when the event has ended", () => {
    render(<EventDetailHeader {...baseProps} isRegistered isAdmin isEnded onTicketOpen={vi.fn()} />)
    expect(screen.queryByRole("button", { name: "events:ticket.open" })).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "events:card.actions.unregister" })
    ).not.toBeInTheDocument()
  })

  it("hides ticket while keeping unregister for registered staff when registration is closed before end", () => {
    render(
      <EventDetailHeader
        {...baseProps}
        isRegistered
        isAdmin
        isEnded={false}
        registrationClosed
        onTicketOpen={vi.fn()}
      />
    )
    expect(screen.queryByRole("button", { name: "events:ticket.open" })).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "events:card.actions.unregister" })
    ).toBeInTheDocument()
  })

  it("hides register when the event has ended even if registrationClosed is false", () => {
    render(
      <EventDetailHeader {...baseProps} isRegistered={false} isEnded registrationClosed={false} />
    )
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
  })

  it("keeps flex-wrap on the action button container so buttons wrap at 320 px width", () => {
    render(
      <EventDetailHeader {...baseProps} isRegistered isAdmin canManage onTicketOpen={vi.fn()} />
    )
    const shareButton = screen.getByRole("button", { name: "events:detail.actions.share" })
    const ticketButton = screen.getByRole("button", { name: "events:ticket.open" })
    const unregisterButton = screen.getByRole("button", { name: "events:card.actions.unregister" })
    const container = shareButton.parentElement
    expect(container).toHaveClass("flex", "flex-wrap")
    expect(ticketButton.parentElement).toBe(container)
    expect(unregisterButton.parentElement).toBe(container)
  })

  it("disables the register action while registration is pending", () => {
    render(<EventDetailHeader {...baseProps} registering />)
    expect(screen.getByRole("button", { name: "events:card.actions.register" })).toBeDisabled()
  })

  it("hides register/unregister and shows admin actions for admins", () => {
    render(<EventDetailHeader {...baseProps} isAdmin canManage />)
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.edit" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.delete" })).toBeInTheDocument()
  })

  it("hides edit and delete from staff who may not change the event", () => {
    render(<EventDetailHeader {...baseProps} isAdmin canManage={false} />)
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "common:buttons.edit" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "common:buttons.delete" })).not.toBeInTheDocument()
  })

  it("fires share and register callbacks", async () => {
    const user = userEvent.setup()
    const onShare = vi.fn()
    const onRegister = vi.fn()
    render(<EventDetailHeader {...baseProps} onShare={onShare} onRegister={onRegister} />)
    await user.click(screen.getByRole("button", { name: "events:detail.actions.share" }))
    await user.click(screen.getByRole("button", { name: "events:card.actions.register" }))
    expect(onShare).toHaveBeenCalledOnce()
    expect(onRegister).toHaveBeenCalledOnce()
  })

  it("fires unregister and admin edit/delete callbacks and disables registration while pending", async () => {
    const user = userEvent.setup()
    const onUnregister = vi.fn()
    const onEditOpen = vi.fn()
    const onDeleteOpen = vi.fn()
    const { rerender } = render(
      <EventDetailHeader
        {...baseProps}
        isRegistered
        onUnregister={onUnregister}
        onEditOpen={onEditOpen}
        onDeleteOpen={onDeleteOpen}
      />
    )

    await user.click(screen.getByRole("button", { name: "events:card.actions.unregister" }))
    expect(onUnregister).toHaveBeenCalledOnce()

    rerender(
      <EventDetailHeader
        {...baseProps}
        isAdmin
        canManage
        registering
        onEditOpen={onEditOpen}
        onDeleteOpen={onDeleteOpen}
      />
    )
    await user.click(screen.getByRole("button", { name: "common:buttons.edit" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.delete" }))
    expect(onEditOpen).toHaveBeenCalledOnce()
    expect(onDeleteOpen).toHaveBeenCalledOnce()
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
  })

  it("uses the English category fallback and ended status when optional dates are absent", () => {
    render(
      <EventDetailHeader
        {...baseProps}
        eventType={undefined}
        eventTypeEn="lecture"
        endsAt={undefined}
        isRegistered={false}
        isEnded
      />
    )

    expect(screen.getByText("events:categories.lecture")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
    expect(screen.getByText("events:card.statuses.ended")).toBeInTheDocument()
  })

  it("omits optional metadata and registration for ended events", () => {
    render(
      <EventDetailHeader
        {...baseProps}
        startsAt={undefined}
        endsAt={undefined}
        location={undefined}
        speaker={undefined}
        isEnded
      />
    )

    expect(screen.queryByText("Main Auditorium")).not.toBeInTheDocument()
    expect(screen.queryByText("Prof. A. Ivanova")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
    expect(screen.getByText("events:card.statuses.ended")).toBeInTheDocument()
  })

  it("does not create empty metadata chips when optional values are absent", () => {
    const { container } = render(
      <EventDetailHeader
        {...baseProps}
        startsAt={undefined}
        endsAt={undefined}
        location={undefined}
        speaker={undefined}
        isEnded
      />
    )

    expect(container.querySelectorAll(".matte-chip")).toHaveLength(1)
  })

  it("keeps the end separator out when no end time is supplied", () => {
    const { container } = render(<EventDetailHeader {...baseProps} endsAt={undefined} />)

    expect(container.querySelector("time")).toHaveTextContent(/^formatted:2026-06-15T14:00:00Z$/)
  })

  it("omits the dateTime attribute when startsAt is not a valid date", () => {
    const { container } = render(
      <EventDetailHeader {...baseProps} startsAt="not-a-date" endsAt={undefined} />
    )

    const time = container.querySelector("time")
    expect(time).not.toBeNull()
    expect(time).not.toHaveAttribute("dateTime")
  })

  it("announces a registered status before the ended status in the live region", () => {
    render(<EventDetailHeader {...baseProps} isRegistered isEnded />)
    const liveRegion = document.querySelector('[aria-live="polite"]')
    expect(liveRegion).toHaveTextContent("events:card.statuses.registered")
    expect(liveRegion).not.toHaveTextContent("events:card.statuses.ended")
  })

  it("keeps the registration live region empty for an open anonymous event", () => {
    render(<EventDetailHeader {...baseProps} />)

    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent("")
  })

  it("formats event dates with the Russian locale when selected", () => {
    const previousLanguage = language.current
    language.current = "ru"
    formatDateMock.mockClear()
    try {
      render(<EventDetailHeader {...baseProps} />)
      expect(formatDateMock).toHaveBeenNthCalledWith(
        1,
        baseProps.startsAt,
        expect.any(Object),
        "ru-RU"
      )
      expect(formatDateMock).toHaveBeenNthCalledWith(
        2,
        baseProps.endsAt,
        expect.any(Object),
        "ru-RU"
      )
    } finally {
      language.current = previousLanguage
    }
  })
})
