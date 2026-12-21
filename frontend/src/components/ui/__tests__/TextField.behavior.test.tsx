import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { TextField } from "@/components/ui/TextField"

describe("TextField markRequired accessibility contract", () => {
  it("sets required and aria-required='true' on both single-line and multiline inputs when markRequired is enabled", async () => {
    const user = userEvent.setup()
    const { unmount } = render(
      <TextField id="student-name" label="Student name" value="" onChange={vi.fn()} markRequired />
    )

    const input = screen.getByLabelText("Student name")
    const label = screen.getByText("Student name").closest("label")
    const asterisk = screen.getByText("*")
    expect(input).toHaveAttribute("id", "student-name")
    expect(input).toHaveAccessibleName("Student name")
    expect(input).toHaveAttribute("required")
    expect(input).toBeRequired()
    expect(input).toHaveAttribute("aria-required", "true")
    expect(label).toHaveAttribute("for", "student-name")
    expect(asterisk).toHaveAttribute("aria-hidden", "true")
    expect(label).not.toContainElement(asterisk)

    await user.click(screen.getByText("Student name"))
    expect(input).toHaveFocus()
    unmount()

    const multiline = render(
      <TextField multiline value="" onChange={vi.fn()} markRequired aria-label="Abstract" />
    )
    const textarea = screen.getByRole("textbox", { name: "Abstract" })
    expect(textarea).toHaveAttribute("required")
    expect(textarea).toBeRequired()
    expect(textarea).toHaveAttribute("aria-required", "true")
    expect(multiline.container.querySelector("label")).toBeNull()
    expect(screen.queryByText("*")).not.toBeInTheDocument()
  })
})
