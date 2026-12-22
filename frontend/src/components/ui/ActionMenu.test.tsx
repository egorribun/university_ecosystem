import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { axe } from "jest-axe"

import {
  ActionMenu,
  focusElementIfPresent,
  focusFirstEnabledMenuItem,
  focusLastEnabledMenuItem,
  getEnabledMenuItems,
  type ActionMenuItem,
} from "./ActionMenu"

/**
 * ActionMenu ARIA + keyboard-nav + interaction tests.
 *
 * Coverage:
 *  - trigger has aria-label / aria-haspopup="menu" / aria-expanded;
 *  - menu opens on click and exposes role="menu" + role="menuitem";
 *  - keyboard nav: Escape closes, ArrowDown focuses first item,
 *    ArrowDown / ArrowUp cycle through items;
 *  - item clicks dispatch onClick + close menu;
 *  - disabled items don't dispatch and skip in arrow nav;
 *  - axe: zero violations open + closed.
 */

const items: ActionMenuItem[] = [
  { label: "Edit", onClick: vi.fn() },
  { label: "Archive", onClick: vi.fn() },
  { label: "Delete", onClick: vi.fn(), variant: "danger" },
]

describe("ActionMenu — focus helpers", () => {
  it("handles an unavailable menu without throwing", () => {
    expect(getEnabledMenuItems(null)).toEqual([])
    expect(() => focusElementIfPresent(null)).not.toThrow()
    expect(() => focusFirstEnabledMenuItem(null)).not.toThrow()
  })

  it("returns enabled controls and focuses a fallback when needed", () => {
    const menu = document.createElement("div")
    const enabled = document.createElement("button")
    const disabled = document.createElement("button")
    disabled.disabled = true
    menu.append(enabled, disabled)
    document.body.append(menu)

    expect(getEnabledMenuItems(menu)).toEqual([enabled])

    const fallback = document.createElement("button")
    document.body.append(fallback)
    focusFirstEnabledMenuItem(null, fallback)
    expect(fallback).toHaveFocus()
    focusElementIfPresent(enabled)
    expect(enabled).toHaveFocus()
    menu.remove()
    fallback.remove()
  })
})

describe("ActionMenu — trigger", () => {
  it("renders the trigger with the documented ARIA shape", () => {
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })
    expect(trigger).toHaveAttribute("aria-haspopup", "menu")
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(trigger.id).not.toBe("")
  })

  it("uses a custom aria-label when supplied", () => {
    render(<ActionMenu items={items} ariaLabel="More actions" />)
    expect(screen.getByRole("button", { name: /more actions/i })).toBeInTheDocument()
  })

  it("uses accessible defaults and the default placement styles", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)

    const trigger = screen.getByRole("button", { name: "Open menu" })
    expect(trigger).toHaveAttribute("id", expect.stringMatching(/^action-menu-/))

    await user.click(trigger)

    const menu = screen.getByRole("menu")
    expect(menu).toHaveClass(
      "absolute",
      "right-0",
      "w-40",
      "bg-surface",
      "border-border-subtle",
      "shadow-md"
    )
    expect(menu.className).not.toMatch(/glass|backdrop-blur/)
    expect(menu).not.toHaveAttribute("aria-describedby")
  })

  it("keeps the trigger and menu items at least 44px tall", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })
    expect(trigger).toHaveClass("h-11", "w-11")

    await user.click(trigger)
    for (const item of screen.getAllByRole("menuitem")) {
      expect(item).toHaveClass("min-h-11")
    }
  })

  it("forwards stable ids, data markers, disabled state, and opt-in initial focus", async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <ActionMenu
        items={items}
        triggerId="article-menu-trigger"
        menuId="article-menu"
        disabled
        autoFocusFirstItem
        triggerDataAttributes={{ "data-card-menu-trigger": "true" }}
        menuDataAttributes={{ "data-card-menu": "true" }}
      />
    )
    const disabledTrigger = screen.getByRole("button", { name: /open menu/i })
    expect(disabledTrigger).toBeDisabled()
    expect(disabledTrigger).toHaveAttribute("id", "article-menu-trigger")
    expect(disabledTrigger).toHaveAttribute("data-card-menu-trigger", "true")
    await user.click(disabledTrigger)
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()

    rerender(
      <ActionMenu
        items={items}
        triggerId="article-menu-trigger"
        menuId="article-menu"
        autoFocusFirstItem
        triggerDataAttributes={{ "data-card-menu-trigger": "true" }}
        menuDataAttributes={{ "data-card-menu": "true" }}
      />
    )
    await user.click(screen.getByRole("button", { name: /open menu/i }))
    expect(screen.getByRole("menu")).toHaveAttribute("id", "article-menu")
    expect(screen.getByRole("menu")).toHaveAttribute("aria-labelledby", "article-menu-trigger")
    expect(screen.getByRole("menu")).toHaveAttribute("data-card-menu", "true")
    expect(screen.getAllByRole("menuitem")[0]).toHaveFocus()
  })

  it("derives the missing ARIA counterpart from either caller-supplied id", async () => {
    const user = userEvent.setup()
    const { unmount } = render(<ActionMenu items={items} triggerId="article-actions" />)

    const trigger = screen.getByRole("button", { name: /open menu/i })
    await user.click(trigger)
    expect(trigger).toHaveAttribute("aria-controls", "article-actions-menu")
    expect(screen.getByRole("menu")).toHaveAttribute("id", "article-actions-menu")
    unmount()

    render(<ActionMenu items={items} menuId="account-actions" />)
    const derivedTrigger = screen.getByRole("button", { name: /open menu/i })
    expect(derivedTrigger).toHaveAttribute("id", "account-actions-button")
    await user.click(derivedTrigger)
    expect(screen.getByRole("menu")).toHaveAttribute("aria-labelledby", "account-actions-button")
  })
})

describe("ActionMenu — open + close", () => {
  it("lets a closed trigger bubble a cancelable Escape to its parent", () => {
    const parentKeyDown = vi.fn()
    render(
      <div role="toolbar" aria-label="Actions boundary" onKeyDown={parentKeyDown}>
        <ActionMenu items={items} />
      </div>
    )

    const trigger = screen.getByRole("button", { name: /open menu/i })
    trigger.focus()
    const dispatched = fireEvent.keyDown(trigger, {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })

    expect(dispatched).toBe(true)
    expect(parentKeyDown).toHaveBeenCalledOnce()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("opens the menu on click and exposes role='menu'", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)
    await user.click(screen.getByRole("button", { name: /open menu/i }))

    const menu = screen.getByRole("menu")
    const trigger = screen.getByRole("button", { name: /open menu/i })
    expect(menu).toBeInTheDocument()
    expect(menu.id).not.toBe("")
    expect(trigger).toHaveAttribute("aria-controls", menu.id)
    expect(menu).toHaveAttribute("aria-labelledby", trigger.id)
    expect(screen.getAllByRole("menuitem")).toHaveLength(items.length)
    expect(screen.getByRole("button", { name: /open menu/i })).toHaveAttribute(
      "aria-expanded",
      "true"
    )
  })

  it("closes on Escape", async () => {
    const user = userEvent.setup()
    const parentKeyDown = vi.fn()
    render(
      <div role="toolbar" aria-label="Actions boundary" onKeyDown={parentKeyDown}>
        <ActionMenu items={items} />
      </div>
    )
    const trigger = screen.getByRole("button", { name: /open menu/i })
    await user.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()

    const dispatched = fireEvent.keyDown(trigger, {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    expect(dispatched).toBe(false)
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(screen.queryByRole("menu")).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it("supports arrow navigation, custom trigger content, and click-outside dismissal", async () => {
    const user = userEvent.setup()
    render(
      <ActionMenu
        placement="bottom-start"
        menuClassName="custom-menu"
        triggerClassName="custom-trigger"
        trigger={<span>Custom trigger</span>}
        items={[
          { label: "Edit", onClick: vi.fn(), icon: <span data-testid="edit-icon" /> },
          { label: "Disabled", onClick: vi.fn(), disabled: true },
          { label: "Delete", onClick: vi.fn(), variant: "danger", ariaLabel: "Remove item" },
        ]}
      />
    )

    const trigger = screen.getByRole("button", { name: /open menu/i })
    expect(screen.getByText("Custom trigger")).toBeInTheDocument()
    await user.click(trigger)
    expect(screen.getByRole("menu")).toHaveClass("left-0", "custom-menu")
    expect(screen.getByTestId("edit-icon")).toBeInTheDocument()

    fireEvent.keyDown(trigger, { key: "ArrowDown" })
    const edit = screen.getByRole("menuitem", { name: "Edit" })
    expect(document.activeElement).toBe(edit)
    const remove = screen.getByRole("menuitem", { name: "Remove item" })
    fireEvent.keyDown(edit, { key: "ArrowDown" })
    expect(remove).toHaveFocus()
    fireEvent.keyDown(remove, { key: "ArrowDown" })
    expect(edit).toHaveFocus()
    fireEvent.keyDown(edit, { key: "ArrowUp" })
    expect(remove).toHaveFocus()

    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(document.activeElement).not.toBe(trigger)
  })

  it("does not steal focus on outside click or when a menu item focuses another element", async () => {
    const user = userEvent.setup()
    let modalButton: HTMLButtonElement | null = null
    render(
      <>
        <ActionMenu
          items={[
            {
              label: "Open dialog",
              onClick: () => modalButton?.focus(),
            },
          ]}
        />
        <input aria-label="Outside field" />
        <button
          type="button"
          ref={(node) => {
            modalButton = node
          }}
        >
          Dialog confirm
        </button>
      </>
    )

    const trigger = screen.getByRole("button", { name: /open menu/i })
    const outsideInput = screen.getByRole("textbox", { name: "Outside field" })
    const dialogConfirm = screen.getByRole("button", { name: "Dialog confirm" })

    await user.click(trigger)
    await user.click(outsideInput)
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(outsideInput).toHaveFocus()

    await user.click(trigger)
    await user.click(screen.getByRole("menuitem", { name: "Open dialog" }))
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(dialogConfirm).toHaveFocus()
  })

  it("closes from a menu-item Escape key", async () => {
    const user = userEvent.setup()
    const parentKeyDown = vi.fn()
    render(
      <div role="toolbar" aria-label="Actions boundary" onKeyDown={parentKeyDown}>
        <ActionMenu items={items} />
      </div>
    )
    await user.click(screen.getByRole("button", { name: /open menu/i }))
    await user.click(screen.getByRole("menuitem", { name: "Edit" }))

    await user.click(screen.getByRole("button", { name: /open menu/i }))
    const edit = screen.getByRole("menuitem", { name: "Edit" })
    edit.focus()
    const dispatched = fireEvent.keyDown(edit, { key: "Escape", cancelable: true })
    expect(dispatched).toBe(false)
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /open menu/i })).toHaveFocus()
  })

  it("closes an open menu when the trigger becomes disabled", async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()
    rerender(<ActionMenu items={items} disabled />)

    expect(trigger).toBeDisabled()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("registers the outside listener only while open", async () => {
    const user = userEvent.setup()
    const addEventListener = vi.spyOn(document, "addEventListener")
    const removeEventListener = vi.spyOn(document, "removeEventListener")
    render(<ActionMenu items={items} />)

    const mousedownRegistrations = () =>
      addEventListener.mock.calls.filter(([type]) => type === "mousedown")
    expect(mousedownRegistrations()).toHaveLength(0)

    await user.click(screen.getByRole("button", { name: /open menu/i }))
    expect(mousedownRegistrations()).toHaveLength(1)

    addEventListener.mockRestore()
    await user.click(screen.getByRole("button", { name: /open menu/i }))
    expect(removeEventListener).toHaveBeenCalledWith("mousedown", expect.any(Function))
    removeEventListener.mockRestore()
  })

  it("derives unique stable relationships for multiple menus without caller ids", async () => {
    const user = userEvent.setup()
    render(
      <>
        <ActionMenu items={items} ariaLabel="First actions" />
        <ActionMenu items={items} ariaLabel="Second actions" />
      </>
    )
    const firstTrigger = screen.getByRole("button", { name: "First actions" })
    const secondTrigger = screen.getByRole("button", { name: "Second actions" })
    expect(firstTrigger.id).not.toBe(secondTrigger.id)

    await user.click(firstTrigger)
    const firstMenu = screen.getByRole("menu")
    expect(firstTrigger).toHaveAttribute("aria-controls", firstMenu.id)
    expect(firstMenu).toHaveAttribute("aria-labelledby", firstTrigger.id)
  })

  it("stops trigger clicks from reaching an ancestor", async () => {
    const user = userEvent.setup()
    const parentClick = vi.fn()
    render(
      <div
        role="toolbar"
        aria-label="Click boundary"
        onClick={parentClick}
        onKeyDown={() => undefined}
      >
        <ActionMenu items={items} />
      </div>
    )

    await user.click(screen.getByRole("button", { name: /open menu/i }))

    expect(parentClick).not.toHaveBeenCalled()
  })

  it("stops menu-item clicks from reaching an ancestor", async () => {
    const user = userEvent.setup()
    const parentClick = vi.fn()
    const itemClick = vi.fn()
    render(
      <div
        role="toolbar"
        aria-label="Click boundary"
        onClick={parentClick}
        onKeyDown={() => undefined}
      >
        <ActionMenu items={[{ label: "Edit", onClick: itemClick }]} />
      </div>
    )

    await user.click(screen.getByRole("button", { name: /open menu/i }))
    await user.click(screen.getByRole("menuitem", { name: "Edit" }))

    expect(itemClick).toHaveBeenCalledOnce()
    expect(parentClick).not.toHaveBeenCalled()
  })

  it("keeps the menu open for an unrelated menu-item key", async () => {
    const user = userEvent.setup()
    const parentKeyDown = vi.fn()
    render(
      <div role="toolbar" aria-label="Keyboard boundary" onKeyDown={parentKeyDown}>
        <ActionMenu items={items} />
      </div>
    )
    await user.click(screen.getByRole("button", { name: /open menu/i }))
    const edit = screen.getByRole("menuitem", { name: "Edit" })

    fireEvent.keyDown(edit, { key: "Tab" })

    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(parentKeyDown).not.toHaveBeenCalled()
  })

  it("toggles the menu closed when the trigger is clicked again", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()
    await user.click(trigger)

    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("prevents only ArrowDown on an open trigger", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)

    const arrowDown = fireEvent.keyDown(trigger, {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    })
    expect(arrowDown).toBe(false)

    const arrowUp = fireEvent.keyDown(trigger, {
      key: "ArrowUp",
      bubbles: true,
      cancelable: true,
    })
    expect(arrowUp).toBe(true)
    expect(screen.getByRole("menu")).toBeInTheDocument()
  })

  it("does not focus a missing first item when ArrowDown finds no enabled item", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={[{ label: "Unavailable", onClick: vi.fn(), disabled: true }]} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)
    expect(() => {
      const dispatched = fireEvent.keyDown(trigger, {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      })

      expect(dispatched).toBe(false)
    }).not.toThrow()
    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("leaves a disabled-only menu keydown unhandled", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={[{ label: "Unavailable", onClick: vi.fn(), disabled: true }]} />)
    await user.click(screen.getByRole("button", { name: /open menu/i }))

    const item = screen.getByRole("menuitem", { name: "Unavailable" })
    const event = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    })
    const preventDefault = vi.spyOn(event, "preventDefault")
    fireEvent(item, event)

    expect(preventDefault).not.toHaveBeenCalled()
  })

  it("navigates enabled items in order and contains their keyboard events", async () => {
    const user = userEvent.setup()
    const parentKeyDown = vi.fn()
    render(
      <div role="toolbar" aria-label="Keyboard boundary" onKeyDown={parentKeyDown}>
        <ActionMenu
          items={[
            { label: "First", onClick: vi.fn() },
            { label: "Disabled", onClick: vi.fn(), disabled: true },
            { label: "Middle", onClick: vi.fn() },
            { label: "Last", onClick: vi.fn() },
          ]}
        />
      </div>
    )

    await user.click(screen.getByRole("button", { name: /open menu/i }))
    const first = screen.getByRole("menuitem", { name: "First" })
    const middle = screen.getByRole("menuitem", { name: "Middle" })
    const last = screen.getByRole("menuitem", { name: "Last" })
    first.focus()

    const down = fireEvent.keyDown(first, {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    })
    expect(down).toBe(false)
    expect(middle).toHaveFocus()
    expect(parentKeyDown).not.toHaveBeenCalled()

    const up = fireEvent.keyDown(middle, {
      key: "ArrowUp",
      bubbles: true,
      cancelable: true,
    })
    expect(up).toBe(false)
    expect(first).toHaveFocus()
    expect(parentKeyDown).not.toHaveBeenCalled()

    last.focus()
    fireEvent.keyDown(last, { key: "ArrowUp", bubbles: true, cancelable: true })
    expect(middle).toHaveFocus()
  })

  it("handles an item Escape directly and restores trigger focus", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)
    const edit = screen.getByRole("menuitem", { name: "Edit" })
    edit.focus()
    const escaped = fireEvent.keyDown(edit, {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    expect(escaped).toBe(false)
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("also closes when Escape is dispatched to the menu container", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)
    const menu = screen.getByRole("menu")
    menu.focus()
    const escaped = fireEvent.keyDown(menu, {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })

    expect(escaped).toBe(false)
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("does not autofocus an item unless explicitly requested", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} autoFocusFirstItem={false} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)

    expect(trigger).toHaveFocus()
  })

  it("keeps focus stable when autofocus has no enabled item to select", async () => {
    const user = userEvent.setup()
    render(
      <ActionMenu
        items={[{ label: "Unavailable", onClick: vi.fn(), disabled: true }]}
        autoFocusFirstItem
      />
    )
    const trigger = screen.getByRole("button", { name: /open menu/i })

    await user.click(trigger)

    expect(trigger).toHaveFocus()
  })
})

describe("ActionMenu — interactions", () => {
  it("invokes the item's onClick and closes the menu", async () => {
    const onEdit = vi.fn()
    const user = userEvent.setup()
    render(
      <ActionMenu
        items={[
          { label: "Edit", onClick: onEdit },
          { label: "Cancel", onClick: vi.fn() },
        ]}
      />
    )

    await user.click(screen.getByRole("button", { name: /open menu/i }))
    await user.click(screen.getByRole("menuitem", { name: "Edit" }))

    expect(onEdit).toHaveBeenCalledOnce()
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("does not invoke disabled items", async () => {
    const onClick = vi.fn()
    const user = userEvent.setup()
    render(<ActionMenu items={[{ label: "Disabled", onClick, disabled: true }]} />)

    await user.click(screen.getByRole("button", { name: /open menu/i }))
    const disabledItem = screen.getByRole("menuitem", { name: "Disabled" })
    disabledItem.removeAttribute("disabled")
    fireEvent.click(disabledItem)

    expect(onClick).not.toHaveBeenCalled()
    expect(screen.getByRole("menu")).toBeInTheDocument()
  })

  it("returns focus to the trigger when the item leaves focus on the page body", () => {
    render(<ActionMenu items={[{ label: "Edit", onClick: vi.fn() }]} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    fireEvent.click(trigger)
    expect(document.body).toHaveFocus()
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }))

    expect(screen.queryByRole("menu")).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it("does not throw when an item callback unmounts the menu", async () => {
    const user = userEvent.setup()
    let unmount: () => void = () => undefined
    const view = render(<ActionMenu items={[{ label: "Remove", onClick: () => unmount() }]} />)
    unmount = view.unmount

    await user.click(screen.getByRole("button", { name: /open menu/i }))
    let clickError: unknown
    try {
      await user.click(screen.getByRole("menuitem", { name: "Remove" }))
    } catch (error) {
      clickError = error
    }
    expect(clickError).toBeUndefined()
  })

  it("exposes stable styling for variants, disabled items, and icons", async () => {
    const user = userEvent.setup()
    render(
      <ActionMenu
        items={[
          { label: "Edit", onClick: vi.fn(), icon: <span data-testid="edit-icon" /> },
          { label: "Delete", onClick: vi.fn(), variant: "danger" },
          { label: "Disabled", onClick: vi.fn(), disabled: true },
        ]}
      />
    )

    await user.click(screen.getByRole("button", { name: /open menu/i }))

    const edit = screen.getByRole("menuitem", { name: "Edit" })
    const deleteItem = screen.getByRole("menuitem", { name: "Delete" })
    const disabled = screen.getByRole("menuitem", { name: "Disabled" })
    expect(edit).toHaveClass("hover:bg-(--bg-surface-hover)", "focus-visible:ring-2")
    expect(edit).toHaveClass("text-text-primary")
    expect(deleteItem).toHaveClass("text-error-text", "hover:bg-error-bg")
    expect(disabled).toHaveClass("cursor-not-allowed", "opacity-medium")
    expect(screen.getByTestId("edit-icon").parentElement).toHaveClass(
      "shrink-0",
      "text-(--text-secondary)"
    )
    expect(screen.getByTestId("edit-icon").parentElement).not.toHaveClass("transition-transform")
  })
})

describe("ActionMenu — header and menu-button keys", () => {
  it("renders a header above the items on one solid surface and describes the menu", async () => {
    const user = userEvent.setup()
    render(
      <ActionMenu
        items={items}
        menuId="account-menu"
        menuClassName="w-64"
        placement="bottom-start"
        header={<p>Ada Lovelace</p>}
        menuDataAttributes={{ "data-account-menu": "true" }}
      />
    )

    await user.click(screen.getByRole("button", { name: /open menu/i }))

    const menu = screen.getByRole("menu")
    const header = document.getElementById("account-menu-header")
    expect(header).toHaveTextContent("Ada Lovelace")
    expect(header).toHaveClass("border-b", "border-border-subtle")
    expect(menu).toHaveAttribute("aria-describedby", "account-menu-header")
    expect(menu).toHaveAttribute("data-account-menu", "true")
    expect(menu).toHaveClass("py-1")
    expect(menu).not.toHaveClass("absolute")
    expect(menu).not.toContainElement(header)

    const surface = menu.parentElement
    expect(surface).toHaveAttribute("data-action-menu-surface", "")
    expect(surface).toContainElement(header)
    expect(surface).toHaveClass("absolute", "left-0", "w-64", "bg-surface", "shadow-md")
    expect(surface).not.toHaveClass("w-40")
  })

  it("keeps the menu and its focused item mounted while the header comes and goes", () => {
    const { rerender } = render(<ActionMenu items={items} menuId="account-menu" />)
    const trigger = screen.getByRole("button", { name: /open menu/i })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: "ArrowDown", bubbles: true, cancelable: true })

    const menu = screen.getByRole("menu")
    const edit = screen.getByRole("menuitem", { name: "Edit" })
    expect(edit).toHaveFocus()

    rerender(<ActionMenu items={items} menuId="account-menu" header={<p>Ada Lovelace</p>} />)
    expect(screen.getByRole("menuitem", { name: "Edit" })).toHaveFocus()
    expect(screen.getByRole("menuitem", { name: "Edit" })).toBe(edit)
    expect(screen.getByRole("menu")).toBe(menu)
    expect(menu).toHaveAccessibleDescription("Ada Lovelace")
    expect(menu).toHaveClass("py-1")
    expect(menu.parentElement).toHaveAttribute("data-action-menu-surface")
    expect(menu.parentElement).toHaveClass("absolute", "w-40")

    rerender(<ActionMenu items={items} menuId="account-menu" />)
    expect(edit).toHaveFocus()
    expect(screen.getByRole("menu")).toBe(menu)
    expect(menu).not.toHaveAttribute("aria-describedby")
    // Without a header the wrapper generates no box: the menu is the surface.
    expect(menu).toHaveClass("absolute", "w-40")
    expect(menu.parentElement).toHaveClass("contents")
    expect(menu.parentElement).not.toHaveAttribute("data-action-menu-surface")
  })

  it("treats a null header as absent", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} header={null} />)

    await user.click(screen.getByRole("button", { name: /open menu/i }))

    expect(screen.getByRole("menu")).toHaveClass("absolute", "w-40")
    expect(screen.getByRole("menu")).not.toHaveAttribute("aria-describedby")
  })

  it("has no axe violations when open with a header", async () => {
    const user = userEvent.setup()
    const { container } = render(<ActionMenu items={items} header={<p>Ada Lovelace</p>} />)
    await user.click(screen.getByRole("button", { name: /open menu/i }))

    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  it("opens a closed menu on ArrowDown and focuses the first enabled item", () => {
    render(
      <ActionMenu
        items={[
          { label: "Unavailable", onClick: vi.fn(), disabled: true },
          { label: "Account", onClick: vi.fn() },
          { label: "Sign out", onClick: vi.fn() },
        ]}
      />
    )
    const trigger = screen.getByRole("button", { name: /open menu/i })
    trigger.focus()

    const dispatched = fireEvent.keyDown(trigger, {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    })

    expect(dispatched).toBe(false)
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("menuitem", { name: "Account" })).toHaveFocus()
  })

  it("opens a closed menu on ArrowUp and focuses the last enabled item", () => {
    render(
      <ActionMenu
        items={[
          { label: "Account", onClick: vi.fn() },
          { label: "Sign out", onClick: vi.fn() },
          { label: "Unavailable", onClick: vi.fn(), disabled: true },
        ]}
      />
    )
    const trigger = screen.getByRole("button", { name: /open menu/i })
    trigger.focus()

    const dispatched = fireEvent.keyDown(trigger, {
      key: "ArrowUp",
      bubbles: true,
      cancelable: true,
    })

    expect(dispatched).toBe(false)
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toHaveFocus()
  })

  it("keeps trigger focus when an arrow key opens a menu without enabled items", () => {
    render(<ActionMenu items={[{ label: "Unavailable", onClick: vi.fn(), disabled: true }]} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })
    trigger.focus()

    fireEvent.keyDown(trigger, { key: "ArrowUp", bubbles: true, cancelable: true })

    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("does not autofocus on a later pointer open after an arrow-key open", async () => {
    const user = userEvent.setup()
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })
    trigger.focus()

    fireEvent.keyDown(trigger, { key: "ArrowDown", bubbles: true, cancelable: true })
    expect(screen.getByRole("menuitem", { name: "Edit" })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Edit" }), { key: "Escape" })
    expect(trigger).toHaveFocus()

    await user.click(trigger)
    expect(trigger).toHaveFocus()
  })

  it("lets a closed trigger ignore unrelated keys", () => {
    render(<ActionMenu items={items} />)
    const trigger = screen.getByRole("button", { name: /open menu/i })

    const dispatched = fireEvent.keyDown(trigger, { key: "a", bubbles: true, cancelable: true })

    expect(dispatched).toBe(true)
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("moves to the first and last enabled items with Home and End", async () => {
    const user = userEvent.setup()
    render(
      <ActionMenu
        items={[
          { label: "First", onClick: vi.fn() },
          { label: "Middle", onClick: vi.fn() },
          { label: "Last", onClick: vi.fn() },
          { label: "Disabled", onClick: vi.fn(), disabled: true },
        ]}
      />
    )
    await user.click(screen.getByRole("button", { name: /open menu/i }))
    const first = screen.getByRole("menuitem", { name: "First" })
    const middle = screen.getByRole("menuitem", { name: "Middle" })
    const last = screen.getByRole("menuitem", { name: "Last" })

    middle.focus()
    expect(fireEvent.keyDown(middle, { key: "End", bubbles: true, cancelable: true })).toBe(false)
    expect(last).toHaveFocus()
    expect(fireEvent.keyDown(last, { key: "Home", bubbles: true, cancelable: true })).toBe(false)
    expect(first).toHaveFocus()
  })

  it("focuses the last enabled item through the exported helper", () => {
    const menu = document.createElement("div")
    const first = document.createElement("button")
    const last = document.createElement("button")
    const disabled = document.createElement("button")
    disabled.disabled = true
    menu.append(first, last, disabled)
    document.body.append(menu)

    focusLastEnabledMenuItem(menu)
    expect(last).toHaveFocus()
    expect(() => focusLastEnabledMenuItem(null)).not.toThrow()
    menu.remove()
  })
})

describe("ActionMenu — accessibility", () => {
  it("has no axe violations when closed", async () => {
    const { container } = render(<ActionMenu items={items} />)
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  it("has no axe violations when open", async () => {
    const user = userEvent.setup()
    const { container } = render(<ActionMenu items={items} />)
    await user.click(screen.getByRole("button", { name: /open menu/i }))
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  it("keeps its component display name for diagnostics", async () => {
    expect((ActionMenu as { displayName?: string }).displayName).toBe("ActionMenu")

    // Re-import after the module cache is reset so the module-level metadata
    // assignment is exercised by per-test coverage as well.
    vi.resetModules()
    const { ActionMenu: reloadedActionMenu } = await import("./ActionMenu")
    expect((reloadedActionMenu as { displayName?: string }).displayName).toBe("ActionMenu")
  })
})

describe("ActionMenu — focus leaving the widget", () => {
  it("dismisses on forward Tab without stealing focus from the next control", async () => {
    const user = userEvent.setup()
    render(
      <>
        <ActionMenu items={items} autoFocusFirstItem />
        <button type="button">Next control</button>
      </>
    )
    await user.click(screen.getByRole("button", { name: /open menu/i }))
    expect(screen.getByRole("menuitem", { name: "Edit" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("menuitem", { name: "Archive" })).toHaveFocus()
    expect(screen.getByRole("menu")).toBeInTheDocument()
    await user.tab()
    expect(screen.getByRole("menuitem", { name: "Delete" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("button", { name: "Next control" })).toHaveFocus()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /open menu/i })).toHaveAttribute(
      "aria-expanded",
      "false"
    )
  })

  it("dismisses when Shift+Tab leaves the trigger for the previous control", async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">Previous control</button>
        <ActionMenu items={items} />
      </>
    )
    const trigger = screen.getByRole("button", { name: /open menu/i })
    await user.click(trigger)
    expect(trigger).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole("button", { name: "Previous control" })).toHaveFocus()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })
})
