import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const translations: Record<string, string> = {
  "navigation:brandAlt": "GUU logo",
  "navigation:brandName": "GUU Ecosystem",
  "navigation:brandDescription": "Everything you need in one place.",
  "navigation:footer.contactTelegram": "Message us on Telegram",
  "navigation:footer.opensNewTab": "opens in a new tab",
  "navigation:footer.contactEmail": "Send an email",
  "navigation:footer.navigationTitle": "Explore",
  "navigation:footer.accountTitle": "Account",
  "navigation:footer.myAccount": "My account",
  "navigation:footer.copyright": "© {{year}} GUU Ecosystem",
  "navigation:footer.careNote": "Created with care for students and staff.",
  "navigation:menu.dashboard": "Dashboard",
  "navigation:menu.news": "News",
  "navigation:menu.schedule": "Schedule",
  "navigation:menu.events": "Events",
  "navigation:menu.map": "Map",
  "navigation:menu.settings": "Settings",
}

const useTranslation = vi.hoisted(() => vi.fn())

vi.mock("react-i18next", () => ({
  useTranslation,
}))

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    search,
    children,
    activeOptions: _activeOptions,
    ...props
  }: {
    to: string
    search?: Record<string, string | undefined>
    children: React.ReactNode
    activeOptions?: unknown
  }) => {
    // Like the router, drop undefined search values from the href.
    const query = new URLSearchParams(
      Object.entries(search ?? {}).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      )
    ).toString()
    return (
      <a href={query ? `${to}?${query}` : to} {...props}>
        {children}
      </a>
    )
  },
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({
    responsiveWidths,
    srcRaw: _srcRaw,
    alt,
    ...props
  }: { responsiveWidths?: number[]; srcRaw?: string; alt?: string } & Record<string, unknown>) => (
    <img {...props} alt={alt ?? ""} data-responsive-widths={responsiveWidths?.join(",")} />
  ),
}))

import Footer from "@/components/layout/Footer"

describe("Footer mutation contracts", () => {
  beforeEach(() => {
    useTranslation.mockImplementation((_namespaces: string[]) => ({
      t: (key: string, values?: { year?: number }) => {
        const value = translations[key] ?? key
        return values?.year === undefined ? value : value.replace("{{year}}", String(values.year))
      },
    }))
  })

  it("requests the navigation namespace and renders every localized contract", () => {
    render(<Footer />)

    expect(useTranslation).toHaveBeenCalledWith(["navigation"])
    expect(screen.getByRole("heading", { level: 2, name: "GUU Ecosystem" })).toBeInTheDocument()
    // The bundled logo has no width variants, so the footer requests none.
    expect(screen.getByAltText("GUU logo")).not.toHaveAttribute("data-responsive-widths")
    expect(screen.getByAltText("GUU logo")).not.toHaveAttribute("sizes")
    expect(screen.getByText("Everything you need in one place.")).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Explore" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Account" })).toBeInTheDocument()
    expect(screen.queryByText("Profile")).not.toBeInTheDocument()
    // Headings use the 600 weight; no heavier weights remain in the footer.
    expect(screen.getByRole("heading", { level: 2, name: "GUU Ecosystem" })).toHaveClass(
      "font-semibold"
    )
    expect(document.querySelector(".font-extrabold, .font-bold, .font-black")).toBeNull()
    expect(screen.getByText("Created with care for students and staff.")).toBeInTheDocument()

    for (const [route, label] of [
      ["/dashboard", "Dashboard"],
      ["/news", "News"],
      ["/schedule", "Schedule"],
      ["/events", "Events"],
      ["/map", "Map"],
      ["/settings", "My account"],
      ["/settings?tab=general", "Settings"],
    ]) {
      expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", route)
    }

    expect(
      screen.getByRole("link", { name: "Message us on Telegram (opens in a new tab)" })
    ).toHaveAttribute("href", "https://t.me/GUUmsk")
    expect(screen.getByText(`© ${new Date().getFullYear()} GUU Ecosystem`)).toBeInTheDocument()
  })
})
