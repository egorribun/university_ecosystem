import { describe, expect, it } from "vitest"
import { render } from "@testing-library/react"

import { Spinner } from "@/components/ui/Spinner"

// Pure presentational — no providers needed; plain render.

describe("Spinner", () => {
  it("renders a hidden default-sized spinner", () => {
    const { container } = render(<Spinner />)
    const span = container.querySelector('span[aria-hidden="true"]')
    expect(span).not.toBeNull()
    expect(span?.className).toContain("h-5")
    expect(span?.className).toContain("w-5")
    expect(span?.className).toContain("animate-spin")
  })

  it("forwards a custom className", () => {
    const { container } = render(<Spinner className="extra" />)
    const span = container.querySelector("span")
    expect(span?.className).toContain("h-5")
    expect(span?.className).toContain("animate-spin")
    expect(span?.className).toContain("extra")
  })
})
