import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"

import { NavbarPill } from "@/components/navbar/NavbarPill"

// Pure prop-driven (only cn) — the 2×2 isCompact × prefersReducedMotion matrix is
// the branch ROI: flat compact surface (never an overlay) + duration classes.

describe("NavbarPill", () => {
  it("uses only transform and opacity transitions without glow or breathing", () => {
    const { container, rerender } = render(
      <NavbarPill isCompact={false} prefersReducedMotion={false}>
        <span>nav</span>
      </NavbarPill>
    )
    expect(screen.getByText("nav")).toBeInTheDocument()
    // Expanded → no gradient overlay.
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull()

    rerender(
      <NavbarPill isCompact prefersReducedMotion={false}>
        <span>nav</span>
      </NavbarPill>
    )
    const outer = container.firstChild as HTMLElement
    expect(outer.className).toContain("transition-[transform,opacity]")
    expect(outer.className).not.toContain("animate-pill-breathe")
    expect(outer.className).not.toContain("box-shadow")
    expect(outer.className).not.toContain("backdrop-filter")
    // Compact → a flat solid surface with no decorative overlay.
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull()
    expect(outer).toHaveClass("bg-surface", "border-border-subtle")
    // No shadow utility: Tailwind's `shadow-none` leaves transparent shadow layers.
    expect(outer.className).not.toMatch(/(?:^|\s)shadow-/u)
  })

  it("disables animation under reduced motion (compact)", () => {
    const { container } = render(
      <NavbarPill isCompact prefersReducedMotion>
        <span>nav</span>
      </NavbarPill>
    )
    const outer = container.firstChild as HTMLElement
    expect(outer.className).toContain("duration-0")
    expect(outer.className).not.toContain("animate-pill-breathe")
  })

  it("uses duration-0 in the expanded reduced-motion state", () => {
    const { container } = render(
      <NavbarPill isCompact={false} prefersReducedMotion>
        <span>nav</span>
      </NavbarPill>
    )
    expect((container.firstChild as HTMLElement).className).toContain("duration-0")
  })
})
