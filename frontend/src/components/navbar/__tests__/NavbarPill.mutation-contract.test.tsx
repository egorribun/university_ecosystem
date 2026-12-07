import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { NavbarPill } from "@/components/navbar/NavbarPill"

const child = <span>navigation content</span>
// Tailwind's `shadow-none` computes to transparent shadow layers, not `none`, so the
// flat pill carries no shadow utility at all.
const NO_SHADOW_UTILITY = /(?:^|\s)shadow-/u

describe("NavbarPill mutation contracts", () => {
  it("preserves the expanded pill geometry and transition contract", () => {
    const { container } = render(
      <NavbarPill isCompact={false} prefersReducedMotion={false}>
        {child}
      </NavbarPill>
    )
    const outer = container.firstElementChild as HTMLElement
    const content = outer.firstElementChild as HTMLElement

    expect(screen.getByText("navigation content")).toBeInTheDocument()
    expect(outer).toHaveClass(
      "flex",
      "w-full",
      "items-center",
      "box-border",
      "transition-[transform,opacity]",
      "duration-500",
      "ease-[var(--ease-premium)]",
      "h-full",
      "max-w-none",
      "rounded-none",
      "bg-transparent",
      "border",
      "border-transparent",
      "px-fluid-x"
    )
    expect(outer.className).not.toMatch(NO_SHADOW_UTILITY)
    expect(content).toHaveClass("relative", "z-[1]", "flex", "w-full", "items-center")
    expect(content).not.toHaveClass("gap-0")
    expect(outer.querySelector('[aria-hidden="true"]')).toBeNull()
  })

  it("preserves the compact flat surface and content layering without an overlay", () => {
    const { container } = render(
      <NavbarPill isCompact prefersReducedMotion={false}>
        {child}
      </NavbarPill>
    )
    const outer = container.firstElementChild as HTMLElement
    const content = outer.firstElementChild as HTMLElement

    expect(outer).toHaveClass(
      "relative",
      "mx-auto",
      "h-(--navbar-pill-h)",
      "max-w-(--navbar-pill-max-w)",
      "rounded-[var(--navbar-pill-radius)]",
      "bg-surface",
      "border",
      "border-border-subtle",
      "px-(--navbar-pill-px)",
      "duration-500"
    )
    expect(outer.className).not.toMatch(NO_SHADOW_UTILITY)
    expect(outer.children).toHaveLength(1)
    expect(content).toHaveClass("relative", "z-[1]", "flex", "w-full", "items-center", "gap-0")
    expect(outer.querySelector('[aria-hidden="true"]')).toBeNull()
    expect(outer.querySelector("[style]")).toBeNull()
  })

  it("uses a zero-duration transition in reduced-motion expanded and compact states", () => {
    const { container, rerender } = render(
      <NavbarPill isCompact={false} prefersReducedMotion>
        {child}
      </NavbarPill>
    )
    expect(container.firstElementChild).toHaveClass("duration-0")

    rerender(
      <NavbarPill isCompact prefersReducedMotion>
        {child}
      </NavbarPill>
    )
    expect(container.firstElementChild).toHaveClass("duration-0", "bg-surface")
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull()
  })
})
