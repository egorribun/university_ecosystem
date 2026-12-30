import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      language: "en",
      changeLanguage: () => Promise.resolve(),
    },
  }),
}))

vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "Europe/Istanbul",
}))

import { EventDetailHeader } from "@/components/events/EventDetailHeader"

const baseProps = {
  title: "AI Research Symposium 2026",
  eventType: "conference",
  participantCount: 248,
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

describe("EventDetailHeader registrationClosed edges", () => {
  it("hides the check-in ticket while keeping unregister when registration closes before the event ends", () => {
    render(
      <EventDetailHeader
        {...baseProps}
        isRegistered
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

  it("hides register when registration closes before the event ends", () => {
    render(
      <EventDetailHeader
        {...baseProps}
        isRegistered={false}
        isEnded={false}
        registrationClosed
        onTicketOpen={vi.fn()}
      />
    )

    expect(
      screen.queryByRole("button", { name: "events:card.actions.register" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "events:ticket.open" })).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "events:card.actions.unregister" })
    ).not.toBeInTheDocument()
  })

  it("disables the unregister action while registration is pending", () => {
    render(<EventDetailHeader {...baseProps} isRegistered registering />)
    expect(screen.getByRole("button", { name: "events:card.actions.unregister" })).toBeDisabled()
  })
})
