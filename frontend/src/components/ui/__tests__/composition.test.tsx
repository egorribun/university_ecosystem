/**
 * Tests for component composition primitives
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { ActionMenu } from "../ActionMenu"

describe("ActionMenu", () => {
  const mockItems = [
    { label: "Edit", onClick: vi.fn() },
    { label: "Delete", onClick: vi.fn(), variant: "danger" as const },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("opens menu on trigger click", async () => {
    const user = userEvent.setup()

    render(<ActionMenu items={mockItems} />)

    const trigger = screen.getByRole("button", { name: "Open menu" })
    await user.click(trigger)

    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(screen.getByText("Edit")).toBeInTheDocument()
    expect(screen.getByText("Delete")).toBeInTheDocument()
  })

  it("calls onClick when item clicked", async () => {
    const user = userEvent.setup()

    render(<ActionMenu items={mockItems} />)

    const trigger = screen.getByRole("button", { name: "Open menu" })
    await user.click(trigger)
    await user.click(screen.getByText("Edit"))

    expect(mockItems[0]!.onClick).toHaveBeenCalledTimes(1)
  })

  it("closes menu after item click", async () => {
    const user = userEvent.setup()

    render(<ActionMenu items={mockItems} />)

    const trigger = screen.getByRole("button", { name: "Open menu" })
    await user.click(trigger)
    await user.click(screen.getByText("Edit"))

    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("closes menu on Escape key", async () => {
    const user = userEvent.setup()

    render(<ActionMenu items={mockItems} />)

    const trigger = screen.getByRole("button", { name: "Open menu" })
    await user.click(trigger)
    await user.keyboard("{Escape}")

    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("disables item when disabled prop is true", async () => {
    const disabledItems = [{ label: "Disabled", onClick: vi.fn(), disabled: true }]
    const user = userEvent.setup()

    render(<ActionMenu items={disabledItems} />)

    const trigger = screen.getByRole("button", { name: "Open menu" })
    await user.click(trigger)

    const disabledButton = screen.getByText("Disabled")
    expect(disabledButton).toBeDisabled()
  })

  it("handles keyboard input with an empty menu", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={[]} />)

    const trigger = screen.getByRole("button", { name: "Open menu" })
    await user.click(trigger)
    fireEvent.keyDown(trigger, { key: "ArrowDown" })

    expect(screen.getByRole("menu")).toBeInTheDocument()
  })
})
