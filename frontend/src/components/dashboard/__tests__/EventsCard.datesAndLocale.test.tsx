import type { AnchorHTMLAttributes, ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DashboardEvent } from "@/hooks/useDashboardEvents"
import { mockBrowserTimeZone } from "@/tests/helpers/browserTimeZone"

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
    vi.unstubAllGlobals()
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

  it("falls back to the browser timezone online when campus config fails", async () => {
    vi.setSystemTime(new Date("2026-06-15T22:00:00.000Z"))
    const fetchMock = vi.fn().mockRejectedValue(new Error("config failed"))
    vi.stubGlobal("fetch", fetchMock)
    eventsState.current = {
      data: [
        {
          id: "evt-browser-fallback",
          title: "Late campus talk",
          starts_at: "2026-06-15T22:30:00.000Z",
          location: "Main Hall",
        },
      ],
      isPending: false,
      isLoading: false,
      isFetching: false,
      isError: false,
    }

    const browser = mockBrowserTimeZone("Europe/Istanbul")
    try {
      const queryClient = new QueryClient()
      render(
        <QueryClientProvider client={queryClient}>
          <LanguageProvider>
            <CampusTimezoneProvider timeZone={null}>
              <EventsCard />
            </CampusTimezoneProvider>
          </LanguageProvider>
        </QueryClientProvider>
      )

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(fetchMock).toHaveBeenCalledWith("/api/v1/campus/config", expect.any(Object))
      const card = screen.getByRole("heading", { name: "Events" }).closest("[aria-busy]")
      expect(card).toHaveAttribute("aria-busy", "false")
      expect(screen.queryByRole("presentation")).not.toBeInTheDocument()
      const todayList = screen.getByRole("list", { name: "Events happening today" })
      const eventButton = within(todayList).getByRole("button", { name: "Late campus talk" })
      expect(within(eventButton).getByText("01:30")).toBeInTheDocument()
      expect(within(eventButton).getByText("16")).toBeInTheDocument()
      expect(within(eventButton).getByText("Jun")).toBeInTheDocument()
      expect(eventButton).toHaveAccessibleDescription(
        "Starts on June 16, 2026 at 01:30 01:30 Main Hall"
      )
    } finally {
      browser.restore()
    }
  })

  it("formats midnight event times with hourCycle h23 instead of hour12 false", () => {
    eventsState.current = {
      data: [
        {
          id: "evt-midnight-hour-cycle",
          title: "Midnight campus talk",
          starts_at: "2026-06-15T00:15:00.000Z",
          location: "Main Hall",
        },
      ],
      isPending: false,
      isLoading: false,
      isFetching: false,
      isError: false,
    }

    const InstalledDateTimeFormat = Intl.DateTimeFormat
    const capturedOptions: (Intl.DateTimeFormatOptions | undefined)[] = []
    const intlSpy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions
    ) {
      capturedOptions.push(options)
      return new InstalledDateTimeFormat(locales, options)
    } as typeof Intl.DateTimeFormat)

    try {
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

      const timeOptions = capturedOptions.filter(
        (options): options is Intl.DateTimeFormatOptions => options?.hour !== undefined
      )
      expect(timeOptions.length).toBeGreaterThan(0)
      for (const options of timeOptions) {
        expect(options.hourCycle).toBe("h23")
        expect(options.hour12).toBeUndefined()
      }
      const todayList = screen.getByRole("list", { name: "Events happening today" })
      const eventButton = within(todayList).getByRole("button", { name: "Midnight campus talk" })
      expect(within(eventButton).getByText("00:15")).toBeInTheDocument()
    } finally {
      intlSpy.mockRestore()
    }
  })
})
