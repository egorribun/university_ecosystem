import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import { NewsDetailSkeleton } from "../NewsDetailSkeleton"

vi.mock("@/components/ui/Skeleton", () => ({
  Skeleton: () => <div data-testid="skeleton" />,
}))

describe("NewsDetailSkeleton", () => {
  it("renders every loading region on flat surfaces without a decorative backdrop", () => {
    const { container } = render(<NewsDetailSkeleton />)

    const root = container.firstElementChild
    expect(root).toHaveClass("news-theme", "relative", "min-h-screen")
    expect(root).not.toHaveClass("aurora-mesh")
    expect(container.querySelector("[aria-hidden='true']")).toBeNull()
    expect(screen.getAllByTestId("skeleton")).toHaveLength(9)
  })
})
