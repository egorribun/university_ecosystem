import { render } from "@testing-library/react"
import { describe, it, expect } from "vitest"

import { EventDetailSkeleton } from "@/components/events/EventDetailSkeleton"

describe("EventDetailSkeleton", () => {
  it("renders the themed skeleton scaffold without decorative layers", () => {
    const { container } = render(<EventDetailSkeleton />)
    const root = container.firstElementChild
    expect(root).not.toBeNull()
    expect(root).toHaveClass("events-theme", "relative", "overflow-clip")
    expect(root).not.toHaveClass("aurora-mesh")
    // The flat look has no aria-hidden backdrop and no blurred orbs.
    expect(container.querySelector("[aria-hidden='true']")).toBeNull()
    expect(container.querySelector("[style*='blur']")).toBeNull()
  })

  it("renders the full set of pulsing placeholder blocks", () => {
    const { container } = render(<EventDetailSkeleton />)
    // Back button, badge, title (x2), meta pills (x3), hero, body (x4),
    // related header + 3 cards — all use animate-pulse.
    const pulses = container.querySelectorAll(".animate-pulse")
    expect(pulses.length).toBeGreaterThanOrEqual(10)
    // Hero image placeholder.
    expect(container.querySelector(".aspect-video")).not.toBeNull()
    // Three related-event card skeletons.
    expect(container.querySelectorAll(".grid > .rounded-xl")).toHaveLength(3)
  })

  it("draws every placeholder on flat semantic surfaces", () => {
    const { container } = render(<EventDetailSkeleton />)
    expect(container.querySelector(".aspect-video")).toHaveClass(
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface-hover"
    )
    for (const card of container.querySelectorAll(".grid > .rounded-xl")) {
      expect(card).toHaveClass("border", "border-border-subtle", "bg-surface")
    }
  })

  it("marks the whole scaffold busy for assistive technology", () => {
    const { container } = render(<EventDetailSkeleton />)
    expect(container.firstElementChild).toHaveAttribute("aria-busy", "true")
  })
})
