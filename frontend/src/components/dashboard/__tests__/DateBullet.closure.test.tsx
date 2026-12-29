import { render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const useTranslationMock = vi.hoisted(() =>
  vi.fn((namespace: string) => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${String(options.date)}` : key,
    namespace,
  }))
)

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))

import { DateBullet } from "@/components/dashboard/DateBullet"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { mockBrowserTimeZone } from "@/tests/helpers/browserTimeZone"

const renderInCampusTimezone = (element: ReactNode) =>
  render(<CampusTimezoneProvider timeZone="Europe/Istanbul">{element}</CampusTimezoneProvider>)

describe("DateBullet closure branches", () => {
  beforeEach(() => {
    useTranslationMock.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders a formatted default bullet", () => {
    renderInCampusTimezone(<DateBullet date="2026-06-15T14:30:00Z" locale="en-US" />)

    const bullet = screen.getByText("15").parentElement
    expect(bullet).toBeInTheDocument()
    expect(bullet).toHaveClass(
      "relative",
      "flex",
      "flex-col",
      "items-center",
      "justify-center",
      "rounded-full",
      "h-12",
      "w-12",
      "min-h-12",
      "min-w-12",
      "border",
      "border-border-subtle",
      "bg-(--bg-surface-hover)",
      "focus-visible:ring-2",
      "focus-visible:ring-brand",
      "focus-visible:ring-offset-1",
      "focus-visible:rounded-full"
    )
    // Flat surface: no radial-gradient "premium" fill and no hover scale.
    expect(bullet?.className).not.toMatch(/date-bullet-premium|hover:scale/)
    expect(screen.getByText("15")).toHaveClass(
      "relative",
      "z-[1]",
      "font-semibold",
      "leading-none",
      "tracking-tight",
      "text-brand",
      "text-base"
    )
    // The month keeps the locale's own case and a readable 12px size.
    expect(screen.getByText("Jun")).toHaveClass(
      "relative",
      "z-[1]",
      "font-medium",
      "leading-tight",
      "text-brand",
      "text-xs"
    )
    expect(screen.getByText("Jun")).not.toHaveClass("uppercase")
    expect(useTranslationMock).toHaveBeenCalledWith("common")
  })

  it("uses the unknown-date fallback and compact sizing", () => {
    const { container } = renderInCampusTimezone(<DateBullet locale="en-US" size="compact" />)

    expect(screen.getByText("—")).toBeInTheDocument()
    expect(screen.getByText("--")).toBeInTheDocument()
    expect(screen.getByText("—").parentElement).toHaveAccessibleDescription("dateUnknown")
    const bullet = container.querySelector(".h-10.w-10")
    expect(bullet).toBeInTheDocument()
    expect(bullet).toHaveClass("min-h-10", "min-w-10")
    expect(screen.getByText("—")).toHaveClass("text-sm")
    expect(screen.getByText("--")).toHaveClass("text-[0.6875rem]")
  })

  it("falls back to the browser timezone when campus configuration is absent", () => {
    const browser = mockBrowserTimeZone("Europe/Istanbul")
    try {
      render(<DateBullet date="2026-06-15T14:30:00Z" locale="en-US" />)

      expect(screen.getByText("15")).toBeInTheDocument()
      expect(screen.getByText("Jun")).toBeInTheDocument()
      expect(screen.getByText("15").parentElement).toHaveAccessibleDescription(/17:30/)
    } finally {
      browser.restore()
    }
  })

  it("keeps the unknown-date fallback during server render when campus configuration is absent", () => {
    const html = renderToString(<DateBullet date="2026-06-15T14:30:00Z" locale="en-US" />)

    expect(html).toContain(">—</span>")
    expect(html).toContain(">--</span>")
    expect(html).toContain(">dateUnknown</span>")
  })

  it("formats the accessible date description in the configured campus timezone", () => {
    renderInCampusTimezone(<DateBullet date="2026-06-15T14:30:00Z" locale="ru-RU" />)

    expect(screen.getByText("15").parentElement).toHaveAccessibleDescription(/17:30/)
  })

  it("keeps the default size when size is omitted", () => {
    const { container } = renderInCampusTimezone(
      <DateBullet date="2026-06-15T14:30:00Z" locale="en-US" />
    )

    expect(container.querySelector(".h-12.w-12.min-h-12.min-w-12")).toBeInTheDocument()
    expect(container.querySelector(".h-10.w-10")).not.toBeInTheDocument()
  })

  it("uses ariaDatePublished by default and ariaDateStarts when requested", () => {
    const { unmount } = renderInCampusTimezone(
      <DateBullet date="2026-06-15T14:30:00Z" locale="en-US" />
    )
    expect(screen.getByText("15").parentElement).toHaveAccessibleDescription(
      /^ariaDatePublished:June 15, 2026/
    )
    unmount()

    renderInCampusTimezone(
      <DateBullet date="2026-06-15T14:30:00Z" locale="en-US" labelKey="ariaDateStarts" />
    )
    expect(screen.getByText("15").parentElement).toHaveAccessibleDescription(
      /^ariaDateStarts:June 15, 2026/
    )
  })

  it("formats midnight hours with hourCycle h23 instead of hour12 false", () => {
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
      render(
        <CampusTimezoneProvider timeZone="UTC">
          <DateBullet date="2026-06-15T00:15:00Z" locale="en-US" />
        </CampusTimezoneProvider>
      )

      const timeOptions = capturedOptions.filter(
        (options): options is Intl.DateTimeFormatOptions => options?.hour !== undefined
      )
      expect(timeOptions.length).toBeGreaterThan(0)
      for (const options of timeOptions) {
        expect(options.hourCycle).toBe("h23")
        expect(options.hour12).toBeUndefined()
      }
      expect(screen.getByText("15").parentElement).toHaveAccessibleDescription(/00:15/)
    } finally {
      intlSpy.mockRestore()
    }
  })
})
