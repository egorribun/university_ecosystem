import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/components/ui/Skeleton", () => ({
  Skeleton: ({
    width,
    height,
    rounded,
    className,
  }: {
    width?: number | string
    height?: number | string
    rounded?: boolean | string
    className?: string
  }) => (
    <div
      data-testid="news-detail-skeleton-cell"
      data-width={String(width)}
      data-height={String(height)}
      data-rounded={String(rounded)}
      className={className}
    />
  ),
}))

import { NewsDetailSkeleton } from "@/components/news/NewsDetailSkeleton"

describe("NewsDetailSkeleton mutation contracts", () => {
  it("keeps flat surfaces and the non-rounded hero media placeholder", () => {
    render(<NewsDetailSkeleton />)

    const cells = screen.getAllByTestId("news-detail-skeleton-cell")
    expect(cells).toHaveLength(9)

    const heroMedia = cells.find((cell) => cell.getAttribute("data-height") === "22rem")
    expect(heroMedia).toBeDefined()
    expect(heroMedia).toHaveAttribute("data-rounded", "false")
    expect(heroMedia).toHaveClass("w-full")
    expect(heroMedia?.parentElement).toHaveClass(
      "overflow-hidden",
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface",
      "shadow-xs"
    )

    const bodyLine = cells.find((cell) => cell.getAttribute("data-width") === "96%")
    expect(bodyLine?.parentElement).toHaveClass(
      "rounded-xl",
      "border-border-subtle",
      "bg-surface",
      "p-8"
    )
  })
})
