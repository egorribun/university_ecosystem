import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const useTranslationMock = vi.hoisted(() => vi.fn())

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))

import { MapHeader } from "@/components/map/MapHeader"

describe("MapHeader mutation contracts", () => {
  it("uses the map namespace and the shared page-header title and badge", () => {
    useTranslationMock.mockReturnValue({ t: (key: string) => `translated:${key}` })

    const { container } = render(<MapHeader />)

    expect(useTranslationMock).toHaveBeenCalledWith("map")
    // The badge sits beside the heading, so the heading name is the bare title.
    expect(
      screen.getByRole("heading", { level: 1, name: "translated:page.title" })
    ).toBeInTheDocument()
    const badge = screen.getByText("translated:page.badge")
    expect(badge).not.toHaveAttribute("role")
    // The shared neutral pill replaced the map-only teal badge.
    expect(badge).toHaveClass("border-border-subtle", "bg-surface", "text-text-secondary")
    expect(badge).not.toHaveClass("text-(--map-badge-text)")
    expect(badge.getAttribute("style")).toBeNull()
    // The search and category row follows 16px below the header.
    expect(container.querySelector("header")).toHaveClass("mb-4")
  })
})
