import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import PageFadeIn from "@/components/motion/PageFadeIn"

describe("PageFadeIn", () => {
  it("renders ready content", () => {
    render(
      <PageFadeIn>
        <span>content</span>
      </PageFadeIn>
    )

    const root = screen.getByText("content").parentElement!
    expect(root).toHaveAttribute("data-page-fade")
    expect(root).toHaveAttribute("data-ready", "true")
    expect(root).not.toHaveAttribute("data-effect")
    expect(root).toHaveClass("relative", "min-h-full")
  })

  it("does not install production scheduling in test mode", () => {
    const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame")

    render(<PageFadeIn>test-mode</PageFadeIn>)

    expect(requestAnimationFrame).not.toHaveBeenCalled()
  })
})
