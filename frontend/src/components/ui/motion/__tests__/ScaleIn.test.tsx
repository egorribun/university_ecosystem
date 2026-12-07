import { describe, expect, it, vi } from "vitest"
import { screen } from "@testing-library/react"

import { ScaleIn } from "@/components/ui/motion/ScaleIn"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

// m.div wrapper — renderWithRouter supplies the LazyMotion(domAnimation) context.

describe("ScaleIn", () => {
  it("renders its children", async () => {
    await renderWithRouter({
      ui: () => (
        <ScaleIn>
          <span>scaled content</span>
        </ScaleIn>
      ),
      authProvider: false,
    })
    expect(screen.getByText("scaled content")).toBeInTheDocument()
  })

  it("forwards className + custom timing props (variants build path)", async () => {
    const { container } = await renderWithRouter({
      ui: () => (
        <ScaleIn className="sc" delay={0.1} duration={0.2} initialScale={0.5}>
          <span>x</span>
        </ScaleIn>
      ),
      authProvider: false,
    })
    expect(container.querySelector(".sc")).not.toBeNull()
  })

  it("renders the paintable initial state in Lighthouse mode", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    try {
      await renderWithRouter({
        ui: () => (
          <ScaleIn>
            <span>lhci scaled content</span>
          </ScaleIn>
        ),
        authProvider: false,
      })
      expect(screen.getByText("lhci scaled content")).toBeInTheDocument()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("renders cleanly under reduced-motion preference", async () => {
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
      await renderWithRouter({
        ui: () => (
          <ScaleIn>
            <span>reduced scaled content</span>
          </ScaleIn>
        ),
        authProvider: false,
      })
      expect(screen.getByText("reduced scaled content")).toBeInTheDocument()
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
})
