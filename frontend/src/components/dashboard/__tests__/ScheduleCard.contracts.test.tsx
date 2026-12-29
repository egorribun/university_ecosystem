import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { AnchorHTMLAttributes, ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DashboardLesson } from "@/hooks/useDashboardSchedule"
import i18n from "@/i18n/config"

const scheduleQueryState = vi.hoisted(() => ({
  current: {
    data: [] as DashboardLesson[] | undefined,
    isLoading: false,
    isFetching: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  },
}))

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
  useRouter: () => ({ preloadRoute: vi.fn(() => Promise.resolve()) }),
}))
vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => scheduleQueryState.current,
}))

import { ScheduleCard } from "@/components/dashboard/ScheduleCard"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

const sampleTime = new Date("2026-07-31T10:30:00.000Z")

function renderScheduleCard() {
  return render(
    <I18nextProvider i18n={i18n}>
      <CampusTimezoneProvider timeZone="UTC">
        <ScheduleCard time={sampleTime} userRole="student" userGroupId="group-1" />
      </CampusTimezoneProvider>
    </I18nextProvider>
  )
}

beforeEach(async () => {
  await i18n.changeLanguage("en")
  scheduleQueryState.current = {
    data: [],
    isLoading: false,
    isFetching: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ScheduleCard contracts", () => {
  it("shows no connection instead of error or empty when offline with empty placeholder data and retries", async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    const refetch = vi.fn()
    scheduleQueryState.current = {
      data: [],
      isLoading: false,
      isFetching: false,
      isPlaceholderData: true,
      isError: true,
      refetch,
    }

    const { container } = renderScheduleCard()

    expect(container.querySelector("[aria-busy]")).toHaveAttribute("aria-busy", "false")
    expect(screen.getByText("No connection")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it("shows skeleton rows while online with empty placeholder data", () => {
    scheduleQueryState.current = {
      data: [],
      isLoading: false,
      isFetching: true,
      isPlaceholderData: true,
      isError: false,
      refetch: vi.fn(),
    }

    const { container } = renderScheduleCard()

    expect(container.querySelector("[aria-busy]")).toHaveAttribute("aria-busy", "true")
    expect(container.querySelector('[role="presentation"]')).toBeInTheDocument()
    expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()
  })
})
