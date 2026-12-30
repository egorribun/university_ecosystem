/**
 * Coverage tests for NavbarOverflowMenu (testing session 9).
 *
 * Previously ~9% covered (only the module import). Exercises: empty-items
 * null render, open/close toggle, Escape + outside-pointerdown close,
 * item click → go() + close, active styling.
 */
import { act, createEvent, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { Home } from "lucide-react"

import { NavbarOverflowMenu } from "@/components/navbar/NavbarOverflowMenu"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import type { NavigationItem } from "@/config/navigation"

const items: NavigationItem[] = [
  { to: "/news", label: "News", icon: Home },
  { to: "/events", label: "Events", icon: Home },
]

const extraRoutes = [
  { path: "/news", Component: () => <div>News page</div> },
  { path: "/events", Component: () => <div>Events page</div> },
]

const renderMenu = async (overrides: Partial<Parameters<typeof NavbarOverflowMenu>[0]> = {}) => {
  const props = {
    items,
    isActive: () => false,
    go: vi.fn(),
    prefersReducedMotion: true,
    ...overrides,
  }
  await renderWithRouter({
    ui: () => (
      <nav>
        <NavbarOverflowMenu {...props} />
      </nav>
    ),
    extraRoutes,
    authProvider: false,
  })
  return props
}

describe("NavbarOverflowMenu", () => {
  it("renders nothing when items list is empty", async () => {
    await renderMenu({ items: [] })
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("opens the menu on trigger click and lists items", async () => {
    await renderMenu()
    const trigger = screen.getByRole("button")
    expect(trigger).toHaveAccessibleName("More navigation")
    expect(document.querySelector(".navbar-desktop-overflow")).toBeInTheDocument()
    expect(trigger).toHaveAttribute("aria-haspopup", "menu")
    expect(trigger).toHaveAttribute("aria-controls", "navbar-overflow-menu")
    expect(document.getElementById("navbar-overflow-menu")).toBeEmptyDOMElement()
    expect(trigger).toHaveClass("size-11")
    expect(trigger).toHaveAttribute("aria-expanded", "false")

    const onTriggerFocus = vi.fn()
    trigger.addEventListener("focus", onTriggerFocus)
    await userEvent.click(trigger)

    expect(onTriggerFocus).not.toHaveBeenCalled()
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    const menu = screen.getByRole("menu")
    expect(document.getElementById("navbar-overflow-menu")).toContainElement(menu)
    expect(screen.getByRole("menuitem", { name: "News" })).toHaveFocus()
    expect(screen.getByRole("menuitem", { name: "Events" })).toBeInTheDocument()
  })

  it("supports roving keyboard focus and restores the trigger on Escape", async () => {
    const user = userEvent.setup()
    await renderMenu()
    const trigger = screen.getByRole("button")
    await user.click(trigger)

    await user.keyboard("{ArrowDown}")
    expect(screen.getByRole("menuitem", { name: "Events" })).toHaveFocus()
    await user.keyboard("{ArrowUp}")
    expect(screen.getByRole("menuitem", { name: "News" })).toHaveFocus()
    await user.keyboard("{Home}")
    expect(screen.getByRole("menuitem", { name: "News" })).toHaveFocus()
    await user.keyboard("{End}")
    expect(screen.getByRole("menuitem", { name: "Events" })).toHaveFocus()
    await user.keyboard("{Escape}")

    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(document.getElementById("navbar-overflow-menu")).toBeEmptyDOMElement()
    expect(trigger).toHaveFocus()
  })

  it("keeps the existing admin visual smoke fallback usable from a closed menu", async () => {
    const adminRoute = "/admin/users"
    const props = await renderMenu({
      items: [{ to: adminRoute, label: "Admin users", icon: Home }],
    })
    const selector = 'nav button[aria-controls="navbar-overflow-menu"]'
    expect(document.querySelector(`nav a[href="${adminRoute}"]`)).not.toBeInTheDocument()
    const trigger = document.querySelector<HTMLButtonElement>(selector)
    expect(trigger).toBeInTheDocument()
    await userEvent.click(trigger!)
    const link = document.querySelector<HTMLAnchorElement>(
      `#navbar-overflow-menu a[href="${adminRoute}"]`
    )
    await waitFor(() => expect(link).toBeVisible())
    await userEvent.click(link!)
    expect(props.go).toHaveBeenCalledWith(adminRoute)
  })

  it("closes the menu on second trigger click", async () => {
    await renderMenu()
    const trigger = screen.getByRole("button")
    await userEvent.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()

    await userEvent.click(trigger)
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("prevents trigger mousedown blur and keeps the menu closed after blur before click", async () => {
    await renderMenu()
    const trigger = screen.getByRole("button")
    await userEvent.click(trigger)
    const firstItem = screen.getByRole("menuitem", { name: "News" })
    expect(firstItem).toHaveFocus()

    const down = createEvent.mouseDown(trigger, { cancelable: true })
    fireEvent(trigger, down)
    if (!down.defaultPrevented) {
      fireEvent.blur(firstItem, { relatedTarget: null })
    }
    fireEvent.click(trigger)

    expect(down.defaultPrevented).toBe(true)
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(trigger).toHaveFocus()
  })

  it("invokes go() and closes when an item is clicked", async () => {
    const props = await renderMenu()
    await userEvent.click(screen.getByRole("button"))
    await userEvent.click(screen.getByText("News"))

    expect(props.go).toHaveBeenCalledWith("/news")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("closes on Escape", async () => {
    await renderMenu()
    await userEvent.click(screen.getByRole("button"))
    expect(screen.getByRole("menu")).toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
  })

  it("stays open for unrelated document keys", async () => {
    await renderMenu()
    await userEvent.click(screen.getByRole("button"))

    fireEvent.keyDown(document, { key: "Enter" })

    expect(screen.getByRole("menu")).toBeInTheDocument()
  })

  it("closes on outside pointerdown but stays open on inside pointerdown", async () => {
    await renderMenu()
    await userEvent.click(screen.getByRole("button"))
    const menu = screen.getByRole("menu")

    fireEvent.pointerDown(menu)
    expect(screen.getByRole("menu")).toBeInTheDocument()

    fireEvent.pointerDown(document.body)
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
  })

  it("closes when focus leaves the menu container", async () => {
    const user = userEvent.setup()
    await renderWithRouter({
      ui: () => (
        <nav>
          <NavbarOverflowMenu
            items={items}
            isActive={() => false}
            go={vi.fn()}
            prefersReducedMotion={true}
          />
          <button type="button">Outside</button>
        </nav>
      ),
      extraRoutes,
      authProvider: false,
    })
    const trigger = screen.getByRole("button", { name: "More navigation" })
    const outside = screen.getByRole("button", { name: "Outside" })
    await user.click(trigger)
    expect(screen.getByRole("menuitem", { name: "News" })).toHaveFocus()

    act(() => outside.focus())

    expect(outside).toHaveFocus()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
  })

  it("marks active items via data-active and highlights the trigger", async () => {
    await renderMenu({ isActive: (to: string) => to === "/news" })
    const trigger = screen.getByRole("button")
    expect(trigger.className).toContain("text-(--nav-active-color)")

    await userEvent.click(trigger)
    const newsLink = screen.getByText("News").closest("a")
    const eventsLink = screen.getByText("Events").closest("a")
    expect(newsLink).toHaveAttribute("data-active", "true")
    expect(eventsLink).not.toHaveAttribute("data-active")
  })

  it("renders 44px trigger sizing with non-reduced motion", async () => {
    await renderMenu({ prefersReducedMotion: false })
    const trigger = screen.getByRole("button")
    expect(trigger.className).toContain("size-11")
    await userEvent.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()
  })

  it("moves ArrowUp focus to the previous item in a longer menu", async () => {
    const user = userEvent.setup()
    await renderMenu({
      items: [...items, { to: "/schedule", label: "Schedule", icon: Home }],
    })
    await user.click(screen.getByRole("button"))
    await user.keyboard("{ArrowDown}")
    expect(screen.getByRole("menuitem", { name: "Events" })).toHaveFocus()

    await user.keyboard("{ArrowUp}")

    expect(screen.getByRole("menuitem", { name: "News" })).toHaveFocus()
  })

  it("consumes Escape and takes over item navigation from the browser", async () => {
    const user = userEvent.setup()
    const props = await renderMenu()
    await user.click(screen.getByRole("button"))

    expect(fireEvent.click(screen.getByRole("menuitem", { name: "Events" }))).toBe(false)
    expect(props.go).toHaveBeenCalledWith("/events")

    await user.click(screen.getByRole("button"))
    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false)
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
  })

  it.each([
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["non-primary button", { button: 1 }],
  ])("leaves %s menuitem clicks to the browser", async (_label, init) => {
    const user = userEvent.setup()
    const props = await renderMenu()
    await user.click(screen.getByRole("button"))
    const link = screen.getByRole("menuitem", { name: "Events" })

    const event = createEvent.click(link, { ...init, cancelable: true })
    fireEvent(link, event)

    expect(event.defaultPrevented).toBe(false)
    expect(props.go).not.toHaveBeenCalled()
  })

  it("ignores already-prevented menuitem clicks", async () => {
    const user = userEvent.setup()
    const props = await renderMenu()
    await user.click(screen.getByRole("button"))
    const link = screen.getByRole("menuitem", { name: "Events" })

    const event = createEvent.click(link, { cancelable: true })
    event.preventDefault()
    fireEvent(link, event)

    expect(props.go).not.toHaveBeenCalled()
  })
})
