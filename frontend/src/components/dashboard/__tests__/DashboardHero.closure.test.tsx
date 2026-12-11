import type { ReactNode } from "react"
import { render, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { checkA11y } from "@/tests/axeTest"
import type { User } from "@/types/User"

const greetingState = vi.hoisted(() => ({
  greeting: "Good morning",
  greetingKey: "morning",
  specialKey: null as string | null,
  emoji: null as string | null,
}))

const useGreetingMock = vi.hoisted(() =>
  vi.fn((_time: Date, _timeZone?: string | null) => greetingState)
)
const useTranslationMock = vi.hoisted(() =>
  vi.fn((_namespaces: string[]) => ({
    t: (key: string, options?: { week?: number }) =>
      options?.week == null ? key : `${key}:${options.week}`,
  }))
)

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))

vi.mock("@/hooks/useGreeting", () => ({
  useGreeting: useGreetingMock,
}))

// Real ISO-week and parity helpers, observed so the clock snapshot and campus
// zone the header passes them can be asserted.
vi.mock("@/utils/scheduleUtils", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/utils/scheduleUtils")
  return {
    ...actual,
    isoWeekNumber: vi.fn(actual.isoWeekNumber),
    nowParity: vi.fn(actual.nowParity),
  }
})

vi.mock("@/components/ui/WeatherWidget", () => ({
  default: () => <div data-testid="weather-widget" />,
}))

vi.mock("@/components/ui/Badge", () => ({
  Badge: ({
    children,
    "aria-label": ariaLabel,
  }: {
    children?: ReactNode
    "aria-label"?: string
  }) => <div aria-label={ariaLabel}>{children}</div>,
}))

vi.mock("framer-motion", () => ({
  m: {
    span: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <span className={className}>{children}</span>
    ),
  },
}))

vi.mock("lucide-react", () => ({
  Sparkles: () => <svg data-testid="sparkles" aria-hidden="true" />,
}))

import { DashboardHero } from "@/components/dashboard/DashboardHero"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { isoWeekNumber, nowParity } from "@/utils/scheduleUtils"

const isoWeekSpy = vi.mocked(isoWeekNumber)
const paritySpy = vi.mocked(nowParity)

// 3 August 2026 is the Monday of ISO week 32 (even).
const baseProps = {
  time: new Date(2026, 7, 3, 9, 15),
  hh: "09",
  mm: "15",
  dateStr: "Monday, 3 August",
  isNarrow: false,
  prefersReducedMotion: false,
}

describe("DashboardHero closure", () => {
  beforeEach(() => {
    greetingState.greeting = "Good morning"
    greetingState.greetingKey = "morning"
    greetingState.specialKey = null
    greetingState.emoji = null
    isoWeekSpy.mockClear()
    paritySpy.mockClear()
    useGreetingMock.mockClear()
    useTranslationMock.mockClear()
  })

  it("renders personalized greeting, a static special marker, and stories", () => {
    greetingState.greeting = "Happy birthday"
    greetingState.greetingKey = "birthday"
    greetingState.specialKey = "birthday"
    greetingState.emoji = "🎉"

    render(
      <DashboardHero
        {...baseProps}
        user={{ full_name: "Ada Lovelace" } as User}
        storiesSlot={<div data-testid="stories-slot">Stories</div>}
      />
    )

    expect(screen.getByRole("heading", { name: /Happy birthday, Ada!/ })).toBeInTheDocument()
    expect(screen.getByTestId("sparkles")).toBeInTheDocument()
    expect(screen.getByText("🎉")).toBeInTheDocument()
    // The last word, "!" and the emoji share one unbreakable run, so the
    // emoji cannot wrap onto a line of its own at 390px.
    const unbreakable = screen.getByText("🎉").parentElement!
    expect(unbreakable).toHaveClass("whitespace-nowrap")
    expect(unbreakable).toHaveTextContent(/^Ada!🎉$/u)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Happy birthday, Ada!🎉$/u)
    expect(screen.getByTestId("stories-slot")).toBeInTheDocument()
    // The strip stays inside the card's padding (it no longer bleeds into it).
    expect(screen.getByTestId("stories-slot").parentElement?.className).not.toMatch(/-mr-/u)
    expect(screen.getByLabelText("common:ariaCurrentTime")).toHaveTextContent("09")
    expect(screen.getByText(/dashboard:academicWeek:/)).toBeInTheDocument()
    expect(screen.getByText("dashboard:parityEven")).toBeInTheDocument()
    expect(screen.getByTestId("weather-widget")).toBeInTheDocument()
    expect(useTranslationMock).toHaveBeenCalledWith(["dashboard", "common"])
    expect(document.querySelector('[class*="animate-[spin_40s_linear_infinite]"]')).toBeNull()
    expect(document.querySelector('[class*="group-hover:translate-x"]')).toBeNull()
    expect(document.querySelector(".animate-dash-colon-blink")).toBeNull()
  })

  it("renders the reduced narrow fallback without optional decorations", () => {
    // Sunday 2 August 2026 still belongs to ISO week 31 (odd).
    const { container } = render(
      <DashboardHero
        {...baseProps}
        time={new Date(2026, 7, 2, 9, 15)}
        user={null}
        isNarrow
        prefersReducedMotion
      />
    )

    expect(screen.getByRole("heading", { name: "Good morning!" })).toBeInTheDocument()
    expect(screen.getByText("morning!")).toHaveClass("whitespace-nowrap")
    expect(screen.queryByTestId("sparkles")).not.toBeInTheDocument()
    expect(screen.queryByText("🎉")).not.toBeInTheDocument()
    expect(screen.getByText("dashboard:parityOdd")).toBeInTheDocument()
    expect(screen.queryByTestId("stories-slot")).not.toBeInTheDocument()
    expect(container.querySelector('[class*="animate-[spin_40s_linear_infinite]"]')).toBeNull()
  })

  it("refreshes academic-week parity when the clock date changes", () => {
    const { rerender } = render(<DashboardHero {...baseProps} user={null} />)
    expect(screen.getByRole("status")).toHaveTextContent("dashboard:academicWeek:32")
    expect(screen.getByText("dashboard:parityEven")).toBeInTheDocument()

    rerender(
      <DashboardHero
        {...baseProps}
        time={new Date(2026, 7, 10, 9, 15)}
        dateStr="Monday, 10 August"
        user={null}
      />
    )

    expect(screen.getByRole("status")).toHaveTextContent("dashboard:academicWeek:33")
    expect(screen.getByText("dashboard:parityOdd")).toBeInTheDocument()
  })

  it("computes ISO academic weeks across year boundaries", () => {
    const cases = [
      [new Date(2021, 0, 1, 9, 15), 53],
      [new Date(2021, 0, 4, 9, 15), 1],
      [new Date(2020, 11, 31, 9, 15), 53],
      [new Date(2022, 0, 1, 9, 15), 52],
    ] as const

    for (const [time, expectedWeek] of cases) {
      const { unmount } = render(
        <DashboardHero
          {...baseProps}
          time={time}
          user={null}
          dateStr={time.toISOString().slice(0, 10)}
        />
      )
      expect(screen.getByRole("status")).toHaveTextContent(`dashboard:academicWeek:${expectedWeek}`)
      unmount()
    }
  })

  it("preserves the flat dashboard header visual contract without decoration", () => {
    render(<DashboardHero {...baseProps} user={null} />)

    const header = screen.getByRole("banner")
    expect(header).toHaveClass(
      "relative",
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface",
      // The dashboard cards' padding rhythm.
      "p-6",
      "md:p-7",
      "greeting-morning"
    )
    expect(header.className).not.toMatch(/\b(?:md:)?p[xy]-\d/)
    expect(header.className).not.toMatch(/glass|backdrop-blur/)
    expect(header).not.toHaveAttribute("style")
    // No decorative gradient accent line above the greeting.
    expect(header.querySelector(".inset-x-\\[20\\%\\]")).toBeNull()

    // CLS reservations only where content can wrap: the phone-height section
    // and the two-line greeting stop at `md`, where both fit on one line.
    const section = header.closest("section")
    expect(section).toHaveClass("min-h-[244px]", "md:min-h-0")
    expect(section?.className).not.toContain("min-h-[260px]")

    const heading = screen.getByRole("heading")
    expect(heading).toHaveClass(
      "font-semibold",
      "leading-[1.15]",
      "tracking-tight",
      "min-h-[2lh]",
      "md:min-h-[1lh]"
    )
    expect(heading).not.toHaveClass("font-extrabold")
    expect(heading).not.toHaveClass("font-display")
    expect(heading).toHaveAttribute(
      "style",
      expect.stringContaining("font-size: clamp(1.75rem, 3vw, 2.75rem)")
    )

    const parity = screen.getByText("dashboard:parityEven")
    expect(parity.parentElement?.textContent).toBe(
      "dashboard:academicWeek:32 · dashboard:parityEven"
    )

    // The clock is set in Onest (ADR-057: one family) with tabular figures,
    // so the digits keep their width as they tick without a monospace face.
    const clock = screen.getByLabelText("common:ariaCurrentTime")
    const digits = clock.querySelector(".tabular-nums")
    expect(digits).toHaveTextContent("09:15")
    expect(clock.outerHTML).not.toContain("font-mono")
  })

  it("keeps browser-local greeting, time, date, and week hidden until the clock is ready", () => {
    render(
      <DashboardHero
        {...baseProps}
        time={new Date(0)}
        isClockReady={false}
        user={{ full_name: "Ada Lovelace" } as User}
      />
    )

    const heading = screen.getByRole("heading", { level: 1 })
    expect(screen.getByRole("banner")).toHaveClass("greeting-night")
    expect(heading).not.toHaveTextContent("Good morning")
    expect(heading).not.toHaveTextContent("Ada!")
    expect(screen.getByLabelText("common:aria.loadingTime")).toHaveTextContent("--:--")
    expect(screen.getByRole("status", { name: "common:aria.loadingGreeting" })).toBeInTheDocument()
    expect(screen.getByLabelText("common:aria.loadingDate")).toBeInTheDocument()
    expect(screen.queryByText("dashboard:academicWeek:32")).not.toBeInTheDocument()
    expect(screen.queryByText("dashboard:parityEven")).not.toBeInTheDocument()
    expect(paritySpy).not.toHaveBeenCalled()
  })

  it("keeps the greeting loading status outside a phrasing-only heading", async () => {
    const { container } = render(
      <DashboardHero
        {...baseProps}
        isClockReady={false}
        user={{ full_name: "Ada Lovelace" } as User}
      />
    )

    const heading = screen.getByRole("heading", { level: 1 })
    const loadingStatus = screen.getByRole("status", { name: "common:aria.loadingGreeting" })

    expect(heading).toHaveAttribute("aria-busy", "true")
    expect(heading).toHaveAccessibleName("common:aria.loadingGreeting")
    expect(heading.querySelector("div")).toBeNull()
    expect(heading.contains(loadingStatus)).toBe(false)
    expect(loadingStatus).toHaveClass("sr-only")
    // One line box tall and top-aligned, so the heading keeps its height when
    // the greeting text replaces the placeholder.
    const placeholder = heading.querySelector("span.skeleton")
    expect(placeholder).toHaveAttribute("style", "width: 14rem;")
    expect(placeholder).toHaveClass("inline-block", "h-[1lh]", "align-top")
    await checkA11y(container)
  })

  it("derives week parity from the same clock snapshot it displays", () => {
    render(<DashboardHero {...baseProps} user={null} />)

    // No campus zone yet: every field falls back to the browser calendar.
    expect(paritySpy).toHaveBeenCalledWith(baseProps.time, null)
    expect(isoWeekSpy).toHaveBeenCalledWith(baseProps.time, null)
    expect(useGreetingMock).toHaveBeenCalledWith(baseProps.time, null)
  })

  it.each([
    // Sunday 18 October 2026 21:30 in UTC (ISO week 42) is already Monday
    // 19 October 00:30 in Moscow (ISO week 43), whatever the browser zone is.
    ["UTC", 42, "dashboard:parityEven"],
    ["Europe/Moscow", 43, "dashboard:parityOdd"],
  ] as const)(
    "reads week, parity and greeting from the %s campus calendar",
    (timeZone, week, parity) => {
      const time = new Date("2026-10-18T21:30:00.000Z")
      render(
        <CampusTimezoneProvider timeZone={timeZone}>
          <DashboardHero {...baseProps} time={time} user={null} />
        </CampusTimezoneProvider>
      )

      const status = screen.getByRole("status")
      expect(status).toHaveTextContent(`dashboard:academicWeek:${week}`)
      expect(within(status).getByText(parity)).toBeInTheDocument()
      expect(paritySpy).toHaveBeenCalledWith(time, timeZone)
      expect(isoWeekSpy).toHaveBeenCalledWith(time, timeZone)
      expect(useGreetingMock).toHaveBeenCalledWith(time, timeZone)
    }
  )

  it("does not mount an empty stories wrapper when no slot is provided", () => {
    render(<DashboardHero {...baseProps} user={null} />)

    const header = screen.getByRole("banner")
    expect(
      [...header.querySelectorAll("div")].some((node) =>
        String(node.className).includes("min-[1220px]:flex-1")
      )
    ).toBe(false)
  })
})
