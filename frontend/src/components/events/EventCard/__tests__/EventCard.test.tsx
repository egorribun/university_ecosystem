import type { AnchorHTMLAttributes, ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

const navigate = vi.hoisted(() => vi.fn())
const adminUser = vi.hoisted(() => ({
  id: "admin-1",
  role: "admin",
  email: "admin@example.test",
  full_name: "Campus Admin",
}))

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
  useNavigate: () => navigate,
  // Required by useLeaveGuard inside EventEditDialog when the draft is dirty.
  useRouter: () => undefined,
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: adminUser, isAuth: true, loading: false }),
}))
vi.mock("@/api/client", () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

import EventCard from "@/components/events/EventCard/EventCard"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

const baseProps = {
  id: "event-card-1",
  title: "Воркшоп по архитектуре",
  title_en: "Initial Title",
  description: "Описание события",
  description_en: "Initial Desc",
  location: "Аудитория 101",
  location_en: "Initial Room",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  event_type: "workshop",
  participant_count: 12,
  is_registered: false,
  created_by: "admin-1",
}

const wrapCard = (queryClient: QueryClient, node: ReactNode) => (
  <QueryClientProvider client={queryClient}>
    <CampusTimezoneProvider timeZone="UTC">{node}</CampusTimezoneProvider>
  </QueryClientProvider>
)

describe("EventCard prop updates", () => {
  it("updates hero image loading priority when priority changes", async () => {
    const queryClient = new QueryClient()
    const { rerender } = render(
      wrapCard(
        queryClient,
        <EventCard {...baseProps} image_url="https://example.test/cover.jpg" priority={false} />
      )
    )

    const image = await screen.findByRole("img", { name: "Event image" })
    expect(image).toHaveAttribute("loading", "lazy")
    expect(image).not.toHaveAttribute("fetchpriority", "high")

    rerender(
      wrapCard(
        queryClient,
        <EventCard {...baseProps} image_url="https://example.test/cover.jpg" priority={true} />
      )
    )

    expect(image).toHaveAttribute("loading", "eager")
    expect(image).toHaveAttribute("fetchpriority", "high")
  })

  it("updates English edit dialog fields when title_en, description_en, or location_en change", async () => {
    const user = userEvent.setup()
    const queryClient = new QueryClient()
    const { rerender } = render(wrapCard(queryClient, <EventCard {...baseProps} />))

    const actionsButton = await screen.findByRole("button", { name: "Event actions" })
    await user.click(actionsButton)
    await user.click(screen.getByRole("menuitem", { name: "Edit" }))

    const dialog = await screen.findByRole("dialog", { name: "Edit event" })
    const titleInput = within(dialog).getByRole("textbox", { name: "Title (English)" })
    const descriptionInput = within(dialog).getByRole("textbox", {
      name: "Description (English)",
    })
    const locationInput = within(dialog).getByRole("textbox", { name: "Location (English)" })

    expect(titleInput).toHaveValue("Initial Title")
    expect(descriptionInput).toHaveValue("Initial Desc")
    expect(locationInput).toHaveValue("Initial Room")

    rerender(wrapCard(queryClient, <EventCard {...baseProps} title_en="Updated Title" />))
    expect(titleInput).toHaveValue("Updated Title")

    rerender(
      wrapCard(
        queryClient,
        <EventCard {...baseProps} title_en="Updated Title" description_en="Updated Desc" />
      )
    )
    expect(descriptionInput).toHaveValue("Updated Desc")

    rerender(
      wrapCard(
        queryClient,
        <EventCard
          {...baseProps}
          title_en="Updated Title"
          description_en="Updated Desc"
          location_en="Updated Room"
        />
      )
    )
    expect(locationInput).toHaveValue("Updated Room")
  })
})
