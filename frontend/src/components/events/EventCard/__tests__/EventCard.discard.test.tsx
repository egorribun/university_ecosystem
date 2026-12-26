import type * as FocusTrap from "focus-trap"
import type { AnchorHTMLAttributes, ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<typeof FocusTrap>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      }),
  }
})
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    ...rest
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { children?: ReactNode; to?: string }) => (
    <a href={to ?? "#"} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  // Required by useLeaveGuard inside EventEditDialog when the draft is dirty.
  useRouter: () => undefined,
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "admin-1", role: "admin", email: "admin@example.test", full_name: "Admin" },
    isAuth: true,
    loading: false,
  }),
}))
vi.mock("@/api/client", () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

import EventCard from "@/components/events/EventCard/EventCard"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

describe("closing the event editor of a card", () => {
  it("gives the focus back to the card's actions button once discarded", async () => {
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CampusTimezoneProvider timeZone="UTC">
          <EventCard
            id="event-card-1"
            title="Architecture workshop"
            description="Hands-on"
            location="Room 101"
            starts_at="2026-06-15T14:00:00Z"
            ends_at="2026-06-15T16:00:00Z"
            event_type="workshop"
            participant_count={12}
            is_registered={false}
            created_by="admin-1"
          />
        </CampusTimezoneProvider>
      </QueryClientProvider>
    )
    const actions = await screen.findByRole("button", { name: "Event actions" })
    await user.click(actions)
    await user.click(screen.getByRole("menuitem", { name: "Edit" }))
    const editor = await screen.findByRole("dialog", { name: "Edit event" })
    await user.type(within(editor).getByRole("textbox", { name: "Speaker" }), "Dr. Petrova")
    await user.keyboard("{Escape}")

    await user.click(screen.getByRole("button", { name: "Discard changes" }))

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() => expect(actions).toHaveFocus())
  })
})
