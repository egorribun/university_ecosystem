import { render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import Footer from "@/components/layout/Footer"

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    activeOptions: _activeOptions,
    search: _search,
    ...rest
  }: {
    to: string
    children?: ReactNode
    activeOptions?: unknown
    search?: unknown
  } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

// Istanbul is already in 2027 while UTC is still in 2026.
const NEW_YEAR_EVE_UTC = new Date("2026-12-31T22:30:00.000Z")

describe("Footer year fallback without campus timezone", () => {
  let previousTimezone: string | undefined

  beforeEach(() => {
    previousTimezone = process.env.TZ
    process.env.TZ = "Europe/Istanbul"
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NEW_YEAR_EVE_UTC)
  })

  afterEach(() => {
    vi.useRealTimers()
    if (previousTimezone === undefined) delete process.env.TZ
    else process.env.TZ = previousTimezone
  })

  it("uses local calendar year on client render when campus timezone is unavailable", () => {
    render(<Footer />)

    const footer = screen.getByRole("contentinfo")
    expect(footer).toHaveTextContent("© 2027 GUU Ecosystem")
    expect(footer).not.toHaveTextContent("© 2026 GUU Ecosystem")
  })

  it("uses UTC calendar year during server rendering when campus timezone is unavailable", () => {
    const html = renderToString(<Footer />)

    expect(html).toContain("© 2026 GUU Ecosystem")
    expect(html).not.toContain("© 2027 GUU Ecosystem")
  })
})
