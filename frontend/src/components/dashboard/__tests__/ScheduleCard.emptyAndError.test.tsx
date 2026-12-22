import type { AnchorHTMLAttributes, ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DashboardLesson } from "@/hooks/useDashboardSchedule"

const scheduleQueryState = vi.hoisted(() => ({
  current: {
    data: undefined as DashboardLesson[] | undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
  },
}))

const preloadRoute = vi.hoisted(() => vi.fn(() => Promise.resolve()))

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    ...rest
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { children?: ReactNode; to?: string }) => (
    <a href={to ?? "/schedule"} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ preloadRoute }),
}))
vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => scheduleQueryState.current,
}))

import { ScheduleCard } from "@/components/dashboard/ScheduleCard"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

const sampleTime = new Date("2026-07-31T10:30:00.000Z")

const renderScheduleCard = () =>
  render(
    <CampusTimezoneProvider timeZone="UTC">
      <ScheduleCard time={sampleTime} userRole="student" userGroupId="group-1" />
    </CampusTimezoneProvider>
  )

describe("ScheduleCard error and cached empty states", () => {
  beforeEach(() => {
    scheduleQueryState.current = {
      data: undefined,
      isLoading: false,
      isFetching: false,
      isError: false,
    }
    preloadRoute.mockClear()
  })

  it("shows both the error alert and cached empty-day notice when a refetch fails with empty cached data", () => {
    scheduleQueryState.current = {
      data: [],
      isLoading: false,
      isFetching: false,
      isError: true,
    }

    renderScheduleCard()

    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong")
    expect(screen.getByText("No classes scheduled today")).toBeInTheDocument()
  })

  it("hides the empty-day notice when the initial schedule request fails without cached data", () => {
    scheduleQueryState.current = {
      data: undefined,
      isLoading: false,
      isFetching: false,
      isError: true,
    }

    renderScheduleCard()

    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong")
    expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()
  })
})
