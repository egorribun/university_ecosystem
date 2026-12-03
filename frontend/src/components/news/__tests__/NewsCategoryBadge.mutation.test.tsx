import { expectInlineStyle } from "@/tests/helpers/expectInlineStyle"
import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getCategoryMeta: vi.fn(() => ({
    labelKey: "news:categories.campus",
    color: "emerald",
  })),
  t: vi.fn((key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key),
  useTranslation: vi.fn(),
}))

vi.mock("@/features/news/categories", () => ({
  getCategoryMeta: mocks.getCategoryMeta,
}))

vi.mock("react-i18next", () => ({
  useTranslation: mocks.useTranslation,
}))

import { NewsCategoryBadge } from "@/components/news/NewsCategoryBadge"

describe("NewsCategoryBadge mutation contracts", () => {
  beforeEach(() => {
    mocks.getCategoryMeta.mockClear()
    mocks.t.mockClear()
    mocks.useTranslation.mockReset().mockReturnValue({ t: mocks.t })
  })

  it("renders the translated small badge and preserves the category accent dot", () => {
    render(<NewsCategoryBadge category="campus" />)

    expect(mocks.useTranslation).toHaveBeenCalledWith(["news"])
    expect(mocks.getCategoryMeta).toHaveBeenCalledWith("campus")
    expect(mocks.t).toHaveBeenCalledWith("news:categories.campus", { defaultValue: "campus" })

    const badge = screen.getByText("campus").closest("span.rounded-full")
    expect(badge).toHaveClass(
      "inline-flex",
      "items-center",
      "rounded-full",
      "border",
      "border-border-subtle",
      "bg-surface",
      "px-2.5",
      "py-0.5",
      "text-xs",
      "font-medium",
      "text-text-primary"
    )
    expect(badge).not.toHaveClass("news-badge-matte")
    expect(badge).not.toHaveClass("uppercase")
    expectInlineStyle(badge, { "--_badge-accent": "var(--cat-emerald-text)" })

    const dot = badge?.querySelector('span[aria-hidden="true"]')
    expect(dot).toHaveClass("mr-1", "inline-block", "h-1.5", "w-1.5", "rounded-full")
    expect(dot).toHaveAttribute("aria-hidden", "true")
    expectInlineStyle(dot, { backgroundColor: "var(--cat-emerald-text)" })
  })

  it("supports the larger badge size without changing its localized label", () => {
    render(<NewsCategoryBadge category="campus" size="md" />)

    const badge = screen.getByText("campus").closest("span.rounded-full")
    expect(badge).toHaveClass(
      "inline-flex",
      "items-center",
      "rounded-full",
      "border",
      "border-border-subtle",
      "bg-surface",
      "px-3",
      "py-1",
      "text-sm",
      "font-medium",
      "text-text-primary"
    )
    expect(screen.getByText("campus")).toBeInTheDocument()
  })
})
