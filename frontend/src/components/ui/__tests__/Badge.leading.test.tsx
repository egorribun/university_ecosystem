import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { Badge } from "@/components/ui/Badge"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const SIZES = [
  ["pill", "xs"],
  ["pill", "sm"],
  ["pill", "md"],
  ["circle", "xs"],
  ["circle", "sm"],
  ["circle", "md"],
] as const

describe("Badge line height", () => {
  it.each(SIZES)("keeps leading-none on the %s %s badge beside its text size", (shape, size) => {
    const { container } = render(
      <Badge shape={shape} size={size}>
        probe
      </Badge>
    )
    const badge = container.firstElementChild as HTMLElement
    expect(badge).toHaveClass("leading-none")
    expectBaseUtility(badge, "line-height", "1")
  })

  it("keeps leading-none beside a call-site text size", () => {
    const { container } = render(<Badge className="mt-2 w-fit text-sm">+20</Badge>)
    const badge = container.firstElementChild as HTMLElement
    expect(badge).toHaveClass("text-sm", "leading-none")
  })

  it("lets a call site choose its own line height", () => {
    const { container } = render(
      <>
        <Badge className="text-base leading-snug">plain</Badge>
        <Badge className="!leading-tight">important</Badge>
        <Badge className="md:leading-tight">responsive</Badge>
      </>
    )
    const [plain, important, responsive] = Array.from(container.children)
    expect(plain).toHaveClass("leading-snug")
    expect(plain).not.toHaveClass("leading-none")
    expect(important).toHaveClass("!leading-tight")
    expect(important).not.toHaveClass("leading-none")
    // A variant-prefixed line height leaves the default in force below it.
    expect(responsive).toHaveClass("md:leading-tight", "leading-none")
  })
})
