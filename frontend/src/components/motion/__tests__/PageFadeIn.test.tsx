import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import PageFadeIn from "@/components/motion/PageFadeIn"

describe("PageFadeIn", () => {
  it("renders ready content with the default delay", () => {
    render(
      <PageFadeIn>
        <span>content</span>
      </PageFadeIn>
    )

    const root = screen.getByText("content").parentElement!
    expect(root).toHaveAttribute("data-page-fade")
    expect(root).toHaveAttribute("data-ready", "true")
    expect(root).not.toHaveAttribute("data-effect")
    expect(root).toHaveStyle({ "--page-fade-delay": "100ms" })
  })

  it("does not install production scheduling in test mode", () => {
    const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame")

    render(<PageFadeIn>test-mode</PageFadeIn>)

    expect(requestAnimationFrame).not.toHaveBeenCalled()
  })
})
