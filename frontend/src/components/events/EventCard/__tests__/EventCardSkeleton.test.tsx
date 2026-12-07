import { expectInlineStyleAbsent } from "@/tests/helpers/expectInlineStyle"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { EventCardSkeleton } from "../EventCardSkeleton"

describe("EventCardSkeleton", () => {
  it("keeps the media placeholder geometry aligned with the rendered event card hero", () => {
    const { container } = render(<EventCardSkeleton />)
    const media = container.querySelector(".skeleton")

    expect(media).toHaveClass("h-48", "sm:h-52")
    expectInlineStyleAbsent(media, { height: "clamp(17.5rem, 50vw, 23.75rem)" })
  })

  it("mirrors the card's frame and content column so the grid does not shift on load", () => {
    const { container } = render(<EventCardSkeleton />)
    const frame = container.firstElementChild
    expect(frame).toHaveClass("events-card-container", "h-full", "rounded-xl", "border")

    // Same column as EventCardContent: padding, gap and a footer pinned to the bottom.
    const column = frame?.children[1]
    expect(column).toHaveClass("flex", "flex-1", "flex-col", "gap-2.5", "p-4", "pt-3")
    expect(column?.firstElementChild).toHaveClass("events-card-title", "leading-snug")
    expect(column?.lastElementChild).toHaveClass(
      "events-card-footer",
      "mt-auto",
      "border-t",
      "pt-2"
    )
    // Each bar is exactly one line box of the row typography it stands in for.
    for (const bar of Array.from(column?.querySelectorAll(".skeleton") ?? [])) {
      expect(bar).toHaveClass("h-[1lh]")
    }
  })
})
