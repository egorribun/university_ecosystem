import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { NewsCardSkeleton } from "@/components/ui/NewsCardSkeleton"

describe("NewsCardSkeleton", () => {
  it("renders the compact card layout", () => {
    const { container } = render(<NewsCardSkeleton />)
    const article = container.querySelector("article")
    expect(article).toHaveClass("flex-col")
    expect(article).not.toHaveClass("lg:flex-row")
    expect(container.querySelectorAll("[aria-hidden='true']")).toHaveLength(6)
  })
})
