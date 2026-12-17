import { render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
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

describe("Footer year fallback without campus timezone", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("uses local calendar year on client render when campus timezone is unavailable", () => {
    vi.spyOn(Date.prototype, "getFullYear").mockReturnValue(2027)
    vi.spyOn(Date.prototype, "getUTCFullYear").mockReturnValue(2026)

    render(<Footer />)

    const footer = screen.getByRole("contentinfo")
    expect(footer).toHaveTextContent("© 2027 GUU Ecosystem")
    expect(footer).not.toHaveTextContent("© 2026 GUU Ecosystem")
  })

  it("uses UTC calendar year during server rendering when campus timezone is unavailable", () => {
    vi.spyOn(Date.prototype, "getFullYear").mockReturnValue(2027)
    vi.spyOn(Date.prototype, "getUTCFullYear").mockReturnValue(2026)

    const html = renderToString(<Footer />)

    expect(html).toContain("© 2026 GUU Ecosystem")
    expect(html).not.toContain("© 2027 GUU Ecosystem")
  })
})
