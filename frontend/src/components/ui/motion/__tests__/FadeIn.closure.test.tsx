import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { FadeIn } from "@/components/ui/motion/FadeIn"

describe("FadeIn direction variants", () => {
  it.each(["down", "left", "right", "none"] as const)(
    "renders the %s initial variant",
    (direction) => {
      render(
        <FadeIn direction={direction} distance={12}>
          {direction}
        </FadeIn>
      )
      expect(screen.getByText(direction)).toBeInTheDocument()
    }
  )

  it("renders the paintable initial state in Lighthouse mode", () => {
    vi.stubEnv("VITE_LHCI", "true")
    try {
      render(
        <FadeIn>
          <span>lhci content</span>
        </FadeIn>
      )
      expect(screen.getByText("lhci content")).toBeInTheDocument()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("renders cleanly under reduced-motion preference", () => {
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }))
    try {
      render(
        <FadeIn>
          <span>reduced fade content</span>
        </FadeIn>
      )
      expect(screen.getByText("reduced fade content")).toBeInTheDocument()
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
})
