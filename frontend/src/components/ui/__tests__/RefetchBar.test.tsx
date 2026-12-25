import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { RefetchBar } from "@/components/ui/RefetchBar"

describe("RefetchBar", () => {
  // jsdom has no layout, so the contract is stated on the box model: a
  // zero-height holder and an out-of-flow bar cannot move what follows.
  it("shows a pulsing bar that takes no space in the flow", () => {
    const { container } = render(<RefetchBar />)
    const holder = container.firstElementChild as HTMLElement
    const bar = holder.firstElementChild as HTMLElement

    expect(holder).toHaveAttribute("aria-hidden", "true")
    expect(holder).toHaveClass("relative", "h-0")
    expect(holder.className).not.toMatch(/(?:^|\s)-?[mp][trblxy]?-/u)
    expect(bar).toHaveClass("absolute", "inset-x-0", "-top-3", "h-0.5", "animate-pulse")
  })
})
