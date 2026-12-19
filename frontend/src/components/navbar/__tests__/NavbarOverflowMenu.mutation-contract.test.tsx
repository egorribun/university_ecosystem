type _MockedModuleType1 = typeof import("react-i18next")
import type { ReactNode } from "react"
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Home } from "lucide-react"
import type { NavigationItem } from "@/config/navigation"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

const state = vi.hoisted(() => ({
  namespaces: [] as unknown[],
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    useTranslation: (namespaces?: unknown) => {
      state.namespaces.push(namespaces)
      return { t: (key: string) => key }
    },
  }
})

vi.mock("framer-motion", async () => {
  const React = await import("react")
  type Props = Record<string, unknown> & { children?: ReactNode }
  const motionOnly = new Set(["initial", "animate", "exit", "transition", "whileTap"])
  const serialise = (value: unknown) => (value === undefined ? "undefined" : JSON.stringify(value))
  const Motion = React.forwardRef<HTMLElement, Props>(function Motion({ children, ...props }, ref) {
    const tag = (props["data-motion-tag"] as string | undefined) ?? "div"
    const cleaned: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(props)) {
      if (key === "data-motion-tag" || motionOnly.has(key)) continue
      cleaned[key] = value
    }
    return React.createElement(
      tag,
      {
        ...cleaned,
        ref,
        "data-motion-initial": serialise(props.initial),
        "data-motion-animate": serialise(props.animate),
        "data-motion-exit": serialise(props.exit),
        "data-motion-transition": serialise(props.transition),
        "data-motion-while-tap": serialise(props.whileTap),
      },
      children as React.ReactNode
    )
  })
  const motion = new Proxy(
    {},
    {
      get: (_target, key) =>
        typeof key === "string"
          ? React.forwardRef<HTMLElement, Props>(function MotionElement(props, ref) {
              return React.createElement(Motion, { ...props, ref, "data-motion-tag": key })
            })
          : undefined,
    }
  )
  return {
    m: motion,
    motion,
    LazyMotion: ({ children }: { children?: ReactNode }) => <>{children}</>,
    domAnimation: {},
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
  }
})

import {
  focusFirstOverflowItem,
  focusOverflowTrigger,
  getOverflowItemAt,
  NavbarOverflowMenu,
} from "@/components/navbar/NavbarOverflowMenu"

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
    prefersReducedMotion: false,
    isCompact: false,
    ...overrides,
  }
  const view = await renderWithRouter({
    ui: () => <NavbarOverflowMenu {...props} />,
    extraRoutes,
    authProvider: false,
  })
  return { props, view }
}

beforeEach(() => {
  state.namespaces.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("NavbarOverflowMenu mutation contract", () => {
  it("keeps focus helpers null-safe and preserves the undefined item sentinel", () => {
    expect(() => focusFirstOverflowItem(null)).not.toThrow()
    expect(() => focusOverflowTrigger(null)).not.toThrow()

    const itemsWithUndefinedProperty = Object.assign(["first"], { undefined: "not-an-item" })
    expect(getOverflowItemAt(itemsWithUndefinedProperty, undefined)).toBeUndefined()
    expect(getOverflowItemAt(itemsWithUndefinedProperty, 0)).toBe("first")
  })

  it("keeps labels, aria state and reduced-motion transitions observable", async () => {
    const { view } = await renderMenu({ prefersReducedMotion: true })
    expect(state.namespaces).toContainEqual(undefined)
    const trigger = screen.getByRole("button", { name: "navigation:aria.overflowMenu" })
    expect(trigger).toHaveAttribute("aria-haspopup", "menu")
    expect(trigger).toHaveAttribute("aria-controls", "navbar-overflow-menu")
    expect(document.getElementById("navbar-overflow-menu")).toBeEmptyDOMElement()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(trigger).toHaveAttribute("data-motion-while-tap", "undefined")
    expect(trigger).toHaveAttribute("data-motion-transition", JSON.stringify({ duration: 0 }))

    await userEvent.click(trigger)
    const menu = screen.getByRole("menu", { name: "navigation:aria.overflowMenu" })
    expect(document.getElementById("navbar-overflow-menu")).toContainElement(menu)
    expect(menu).toHaveAttribute(
      "data-motion-initial",
      JSON.stringify({ opacity: 0, scale: 0.95, y: -4 })
    )
    expect(menu).toHaveAttribute(
      "data-motion-animate",
      JSON.stringify({ opacity: 1, scale: 1, y: 0 })
    )
    expect(menu).toHaveAttribute(
      "data-motion-exit",
      JSON.stringify({ opacity: 0, scale: 0.95, y: -4 })
    )
    expect(menu).toHaveAttribute("data-motion-transition", JSON.stringify({ duration: 0 }))
    expect(screen.getAllByRole("menuitem")).toHaveLength(2)
    expect(
      screen.getAllByRole("menuitem").every((item) => item.getAttribute("tabindex") === "-1")
    ).toBe(true)
    view.unmount()
  })

  it("drops the colour transition duration and shows the muted idle style under reduced motion", async () => {
    const { view } = await renderMenu({ prefersReducedMotion: true })
    const trigger = screen.getByRole("button", { name: "navigation:aria.overflowMenu" })

    expect(trigger).toHaveClass("duration-0")
    expect(trigger).not.toHaveClass("duration-200")
    expect(trigger).toHaveClass(
      "text-(--text-secondary)",
      "hover:text-(--text-primary)",
      "hover:bg-(--bg-surface-hover)/[calc(var(--opacity-soft)*100%)]"
    )
    expect(trigger).not.toHaveClass("nav-active", "text-(--nav-active-color)")
    view.unmount()
  })

  it("highlights the trigger instead of the idle style when a hidden link is the current page", async () => {
    const { view } = await renderMenu({ isActive: (to: string) => to === "/events" })
    const trigger = screen.getByRole("button", { name: "navigation:aria.overflowMenu" })

    expect(trigger).toHaveClass("duration-200", "nav-active", "text-(--nav-active-color)")
    expect(trigger).not.toHaveClass("duration-0", "text-(--text-secondary)")
    view.unmount()
  })

  it("wraps recognized keyboard navigation and ignores keys without a next item", async () => {
    const { view } = await renderMenu({ items: [items[0]!] })
    const trigger = screen.getByRole("button", { name: "navigation:aria.overflowMenu" })
    await userEvent.click(trigger)
    const menu = screen.getByRole("menu")
    const item = screen.getByRole("menuitem", { name: "News" })
    expect(item).toHaveFocus()

    const unrelated = new KeyboardEvent("keydown", {
      key: "PageDown",
      bubbles: true,
      cancelable: true,
    })
    menu.dispatchEvent(unrelated)
    expect(unrelated.defaultPrevented).toBe(false)
    expect(menu).toBeInTheDocument()

    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    menu.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(false)
    expect(menu).toBeInTheDocument()

    const arrowDown = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    })
    menu.dispatchEvent(arrowDown)
    expect(arrowDown.defaultPrevented).toBe(true)
    expect(item).toHaveFocus()

    const arrowUp = new KeyboardEvent("keydown", {
      key: "ArrowUp",
      bubbles: true,
      cancelable: true,
    })
    menu.dispatchEvent(arrowUp)
    expect(arrowUp.defaultPrevented).toBe(true)
    expect(item).toHaveFocus()
    view.unmount()
  })

  it("wraps between multiple items and honors Home/End boundaries", async () => {
    const { view } = await renderMenu()
    const trigger = screen.getByRole("button", { name: "navigation:aria.overflowMenu" })
    await userEvent.click(trigger)
    const menu = screen.getByRole("menu")
    const [news, events] = screen.getAllByRole("menuitem")
    expect(news).toHaveFocus()

    await userEvent.keyboard("{ArrowUp}")
    expect(events).toHaveFocus()
    await userEvent.keyboard("{ArrowDown}")
    expect(news).toHaveFocus()
    await userEvent.keyboard("{End}")
    expect(events).toHaveFocus()
    await userEvent.keyboard("{Home}")
    expect(news).toHaveFocus()
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }))
    expect(news).toHaveFocus()
    view.unmount()
  })

  it("removes outside and Escape listeners when the menu closes", async () => {
    const add = vi.spyOn(document, "addEventListener")
    const remove = vi.spyOn(document, "removeEventListener")
    const { view } = await renderMenu()
    const trigger = screen.getByRole("button", { name: "navigation:aria.overflowMenu" })
    await userEvent.click(trigger)
    expect(add.mock.calls.some(([type]) => type === "pointerdown")).toBe(true)
    expect(add.mock.calls.some(([type]) => type === "keydown")).toBe(true)

    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    expect(remove.mock.calls.some(([type]) => type === "pointerdown")).toBe(true)
    expect(remove.mock.calls.some(([type]) => type === "keydown")).toBe(true)
    view.unmount()
  })

  it("does not install document listeners while closed and exposes the non-reduced motion contract", async () => {
    const add = vi.spyOn(document, "addEventListener")
    const { view } = await renderMenu({ prefersReducedMotion: false })
    expect(add.mock.calls.some(([type]) => type === "pointerdown")).toBe(false)
    expect(add.mock.calls.some(([type]) => type === "keydown")).toBe(false)

    const trigger = screen.getByRole("button", { name: "navigation:aria.overflowMenu" })
    expect(trigger).toHaveClass("duration-200")
    expect(trigger).toHaveAttribute("data-motion-while-tap", JSON.stringify({ scale: 0.95 }))
    await userEvent.click(trigger)
    const menu = screen.getByRole("menu")
    expect(menu).toHaveAttribute(
      "data-motion-transition",
      JSON.stringify({ duration: 0.15, ease: [0.16, 1, 0.3, 1] })
    )
    view.unmount()
  })
})
