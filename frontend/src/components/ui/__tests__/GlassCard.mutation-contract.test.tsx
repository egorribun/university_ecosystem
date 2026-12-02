import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { GlassCard } from "@/components/ui/GlassCard"

const TRANSLUCENT_OR_BLURRED = /glass|backdrop-blur|bg-linear|noise|shadow-premium/

describe("GlassCard mutation contracts", () => {
  it("renders a flat solid surface, content layer, and DOM props", () => {
    render(
      <GlassCard data-testid="glass-card" className="custom-panel" aria-label="Glass panel">
        <span>Panel content</span>
      </GlassCard>
    )

    const card = screen.getByTestId("glass-card")
    expect(card).toHaveAttribute("aria-label", "Glass panel")
    expect(card).toHaveClass(
      "relative",
      "overflow-hidden",
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface",
      "text-text-primary",
      "transition-colors",
      "duration-fast",
      "custom-panel"
    )
    expect(card.className).not.toMatch(TRANSLUCENT_OR_BLURRED)
    expect(card.querySelector(".pointer-events-none")).toBeNull()
    expect(card.children).toHaveLength(1)
    expect(card.querySelector(".relative.z-surface")).toContainElement(
      screen.getByText("Panel content")
    )
  })

  it.each([
    ["low", []],
    ["medium", []],
    ["high", []],
    ["elevated", ["shadow-sm"]],
  ] as const)("keeps the %s intensity flat", (intensity, expectedClasses) => {
    render(
      <GlassCard data-testid={`glass-${intensity}`} intensity={intensity}>
        {intensity}
      </GlassCard>
    )
    const card = screen.getByTestId(`glass-${intensity}`)
    expect(card).toHaveClass("bg-surface", "border-border-subtle", ...expectedClasses)
    expect(card.className).not.toMatch(TRANSLUCENT_OR_BLURRED)
    if (expectedClasses.length === 0) expect(card).not.toHaveClass("shadow-sm")
  })

  it.each([
    ["none", "rounded-none"],
    ["sm", "rounded-sm"],
    ["md", "rounded-md"],
    ["lg", "rounded-lg"],
    ["xl", "rounded-xl"],
    ["2xl", "rounded-2xl"],
    ["3xl", "rounded-3xl"],
  ] as const)("applies the %s radius variant", (radius, expectedClass) => {
    render(
      <GlassCard data-testid={`radius-${radius}`} radius={radius}>
        {radius}
      </GlassCard>
    )
    expect(screen.getByTestId(`radius-${radius}`)).toHaveClass(expectedClass)
  })

  it("adds interactive affordances only when requested", () => {
    const { rerender } = render(
      <GlassCard data-testid="interactive" interactive>
        Interactive
      </GlassCard>
    )
    const card = screen.getByTestId("interactive")
    expect(card).toHaveClass("cursor-pointer", "hover:border-border-strong")

    rerender(
      <GlassCard data-testid="interactive" interactive={false}>
        Static
      </GlassCard>
    )
    expect(card).not.toHaveClass("cursor-pointer")
    expect(card).not.toHaveClass("hover:border-border-strong")
  })
})
