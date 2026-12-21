import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { EventAdminActions } from "@/components/events/EventCard/EventAdminActions"

function ControlledEventAdminActions() {
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  return (
    <EventAdminActions
      menuAnchor={menuAnchor}
      setMenuAnchor={setMenuAnchor}
      onEdit={vi.fn()}
      onDelete={vi.fn()}
      menuId="event-admin-keyboard-menu"
    />
  )
}

describe("EventAdminActions keyboard navigation", () => {
  it("moves focus from the last menu item back to the first on ArrowUp", async () => {
    const user = userEvent.setup()
    render(<ControlledEventAdminActions />)

    await user.click(screen.getByRole("button", { name: "Event actions" }))

    const editItem = screen.getByRole("menuitem", { name: "Edit" })
    const deleteItem = screen.getByRole("menuitem", { name: "Delete" })
    expect(editItem).toHaveFocus()

    await user.keyboard("{ArrowDown}")
    expect(deleteItem).toHaveFocus()

    await user.keyboard("{ArrowUp}")
    expect(editItem).toHaveFocus()
  })

  it("enters the menu at the first item on ArrowDown and the last item on ArrowUp when the menu container has focus", async () => {
    const user = userEvent.setup()
    render(<ControlledEventAdminActions />)

    await user.click(screen.getByRole("button", { name: "Event actions" }))

    const menu = screen.getByRole("menu")
    const editItem = screen.getByRole("menuitem", { name: "Edit" })
    const deleteItem = screen.getByRole("menuitem", { name: "Delete" })

    menu.focus()
    expect(menu).toHaveFocus()
    await user.keyboard("{ArrowDown}")
    expect(editItem).toHaveFocus()

    menu.focus()
    expect(menu).toHaveFocus()
    await user.keyboard("{ArrowUp}")
    expect(deleteItem).toHaveFocus()
  })
})
