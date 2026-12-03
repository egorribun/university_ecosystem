import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { DetailRow } from "@/components/profile/DetailRow"

describe("DetailRow mutation contracts", () => {
  it.each([undefined, null, ""])("omits nullish or empty values (%s)", (value) => {
    const { container } = render(<DetailRow label="About" value={value} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("renders zero, false, and rich nodes instead of treating them as empty", () => {
    const { rerender } = render(<DetailRow label="Count" value={0} />)
    expect(screen.getByText("Count")).toBeInTheDocument()
    expect(screen.getByText("0")).toBeInTheDocument()

    rerender(<DetailRow label="Enabled" value={false} />)
    expect(screen.getByText("Enabled")).toBeInTheDocument()
    expect(screen.getByText("Enabled").nextElementSibling).toBeInTheDocument()

    rerender(<DetailRow label="About" value={<strong data-testid="rich-value">Details</strong>} />)
    expect(screen.getByTestId("rich-value")).toBeInTheDocument()
  })

  it("renders a term/description pair that can span the details grid", () => {
    const { container, rerender } = render(
      <dl>
        <DetailRow label="Department" value="Computer Science" />
      </dl>
    )
    const row = container.querySelector(".profile-detail-row")!
    expect(row).toHaveClass("flex", "min-w-0", "flex-col")
    expect(row).not.toHaveClass("sm:col-span-2")
    expect(row.querySelector("dt")).toHaveTextContent("Department")
    expect(row.querySelector("dd")).toHaveTextContent("Computer Science")

    rerender(
      <dl>
        <DetailRow label="About" value="Long text" wide />
      </dl>
    )
    expect(container.querySelector(".profile-detail-row")).toHaveClass("sm:col-span-2")
  })
})
