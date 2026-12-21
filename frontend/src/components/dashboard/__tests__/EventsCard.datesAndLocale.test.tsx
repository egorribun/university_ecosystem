import type { AnchorHTMLAttributes, ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DashboardEvent } from "@/hooks/useDashboardEvents"

const { eventsState, mockNavigate } = vi.hoisted(() => ({
  eventsState: {
    current: {
      data: [] as DashboardEvent[] | undefined,
      isPending: false,
      isLoading: false,
      isFetching: false,
      isError: false,
    },
  },
  mockNavigate: vi.fn(),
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
  useNavigate: () => mockNavigate,
}))
vi.mock("@/hooks/useDashboardEvents", () => ({
  useDashboardEvents: () => eventsState.current,
  prefetchDashboardEvents: vi.fn(),
}))
vi.mock("@/api/hooks/events", () => ({
  prefetchEventsListQuery: vi.fn(),
  EVENTS_PAGE_SIZE: 20,
}))

import { EventsCard } from "@/components/dashboard/EventsCard"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { LanguageProvider } from "@/contexts/LanguageContext"

describe("EventsCard date boundary handling", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))
    window.localStorage.setItem("ue:language", "en")
    mockNavigate.mockReset()
  })

  afterEach(() => {
    window.localStorage.removeItem("ue:language")
    vi.useRealTimers()
  })

  it("keeps events on their start day when ends_at equals midnight start or precedes start on the prior day", () => {
    eventsState.current = {
      data: [
        {
          id: "evt-midnight-point",
          title: "Midnight point event",
          starts_at: "2026-06-15T00:00:00.000Z",
          ends_at: "2026-06-15T00:00:00.000Z",
          location: "Main Hall",
        },
        {
          id: "evt-ended-previous-day",
          title: "Ended previous day",
          starts_at: "2026-06-15T02:00:00.000Z",
          ends_at: "2026-06-14T23:00:00.000Z",
          location: "Room 204",
        },
      ],
      isPending: false,
      isLoading: false,
      isFetching: false,
      isError: false,
    }

    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>
          <CampusTimezoneProvider timeZone="UTC">
            <EventsCard />
          </CampusTimezoneProvider>
        </LanguageProvider>
      </QueryClientProvider>
    )

    const todayList = screen.getByRole("list", { name: "Events happening today" })
    expect(
      within(todayList).getByRole("button", { name: "Midnight point event" })
    ).toBeInTheDocument()
    expect(
      within(todayList).getByRole("button", { name: "Ended previous day" })
    ).toBeInTheDocument()
  })
})
