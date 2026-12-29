import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type HTMLAttributes, type ReactNode } from "react"
import type * as FocusTrapModule from "focus-trap"

const motionState = vi.hoisted(() => ({
  entries: [] as Array<{ tag: string; props: Record<string, unknown> }>,
}))

const translationState = vi.hoisted(() => ({
  useTranslation: vi.fn(() => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  })),
}))

const overlayState = vi.hoisted(() => ({
  setOverlayState: vi.fn(),
}))

const trapState = vi.hoisted(() => ({
  lastTrap: undefined as { deactivate: () => void } | undefined,
}))

const swipeState = vi.hoisted(() => ({
  config: undefined as
    | {
        direction: string
        threshold: number
        enabled: boolean
        onSwipeClose: () => void
      }
    | undefined,
  dragOffset: 12,
}))

const serializeMotionValue = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  return typeof value === "string" ? value : JSON.stringify(value)
}

vi.mock("framer-motion", () => {
  const makeMotionElement = (tag: string) => {
    const MotionElement = ({
      children,
      initial,
      animate,
      exit,
      transition,
      whileTap,
      variants: _variants,
      ...props
    }: HTMLAttributes<HTMLElement> &
      Record<string, unknown> & {
        children?: ReactNode
        initial?: unknown
        animate?: unknown
        exit?: unknown
        transition?: unknown
        whileTap?: unknown
      }) => {
      motionState.entries.push({
        tag,
        props: { initial, animate, exit, transition, whileTap, ...props },
      })
      return createElement(
        tag,
        {
          ...props,
          "data-motion-initial": serializeMotionValue(initial),
          "data-motion-animate": serializeMotionValue(animate),
          "data-motion-exit": serializeMotionValue(exit),
          "data-motion-transition": serializeMotionValue(transition),
          "data-motion-while-tap": serializeMotionValue(whileTap),
        },
        children
      )
    }
    return MotionElement
  }

  return {
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
    m: {
      button: makeMotionElement("button"),
      div: makeMotionElement("div"),
      li: makeMotionElement("li"),
    },
  }
})

vi.mock("react-i18next", () => ({ useTranslation: translationState.useTranslation }))

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    onClick,
    viewTransition,
    children,
    ...props
  }: {
    to: string
    onClick?: () => void
    viewTransition?: boolean
    children?: ReactNode
  }) => (
    <a
      href={to}
      onClick={onClick}
      data-view-transition={serializeMotionValue(viewTransition)}
      {...props}
    >
      {children}
    </a>
  ),
}))

vi.mock("@/contexts/AppShellContext", () => ({ useAppShell: () => overlayState }))

vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<typeof FocusTrapModule>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) => {
      const trap = actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { displayCheck: "none" },
      })
      trapState.lastTrap = trap
      return trap
    },
  }
})

vi.mock("@/hooks/useSwipeGesture", () => ({
  useSwipeGesture: (config: typeof swipeState.config) => {
    swipeState.config = config
    return {
      dragOffset: swipeState.dragOffset,
      handlers: { onTouchEnd: () => swipeState.config?.onSwipeClose() },
    }
  },
}))

vi.mock("@/components/navbar/MobileDrawerProfile", () => ({
  MobileDrawerProfile: ({ onProfileClick }: { onProfileClick: () => void }) => (
    <button type="button" onClick={onProfileClick}>
      profile-action
    </button>
  ),
}))

vi.mock("@/components/navbar/MobileDrawerQuickActions", () => ({
  MobileDrawerQuickActions: ({
    onSearch,
    onNotifications,
    onSettings,
  }: {
    onSearch: () => void
    onNotifications: () => void
    onSettings: () => void
  }) => (
    <div>
      <button type="button" onClick={onSearch}>
        search-action
      </button>
      <button type="button" onClick={onNotifications}>
        notifications-action
      </button>
      <button type="button" onClick={onSettings}>
        settings-action
      </button>
    </div>
  ),
}))

import MobileMenu, { clickGlobalNotifications, getMobileDrawerOffset } from "../MobileMenu"

const links = [
  { to: "/", label: "Home" },
  { to: "/dashboard", label: "Dashboard" },
  { to: "/schedule", label: "Schedule", icon: () => <span data-testid="schedule-icon" /> },
]

const user = { id: "user-1", email: "user@example.com" } as never

beforeEach(() => {
  motionState.entries.length = 0
  translationState.useTranslation.mockClear()
  overlayState.setOverlayState.mockClear()
  trapState.lastTrap = undefined
  swipeState.config = undefined
  swipeState.dragOffset = 12
})

const getActiveElement = (): HTMLElement | null =>
  document.activeElement instanceof HTMLElement ? document.activeElement : null

function renderMenu(overrides: Partial<React.ComponentProps<typeof MobileMenu>> = {}) {
  const onClose = vi.fn()
  const go = vi.fn()
  const props = {
    isOpen: true,
    onClose,
    menuLinks: links,
    isActive: (to: string) => to === "/dashboard",
    go,
    user,
    isAuth: true,
    prefersReducedMotion: false,
    ...overrides,
  }
  return { onClose, go, props, ...render(<MobileMenu {...props} />) }
}

describe("MobileMenu closure paths", () => {
  it("keeps drawer offsets non-negative and tolerates a missing shell trigger", () => {
    expect(getMobileDrawerOffset(12)).toBe(12)
    expect(getMobileDrawerOffset(0)).toBe(0)
    expect(getMobileDrawerOffset(-12)).toBe(0)
    expect(getMobileDrawerOffset(Number.NaN)).toBe(0)
    expect(() => clickGlobalNotifications()).not.toThrow()
  })

  it("resolves the navbar trigger target without exposing a closed dialog", () => {
    const { props, rerender } = renderMenu({ isOpen: false })
    const controlledId = "mobile-drawer"
    const closedTarget = document.getElementById(controlledId)

    expect(closedTarget).toBeInTheDocument()
    expect(closedTarget).not.toBeVisible()
    expect(screen.queryByRole("dialog", { hidden: true })).not.toBeInTheDocument()
    expect(screen.queryByTestId("mobile-menu-backdrop")).not.toBeInTheDocument()

    rerender(<MobileMenu {...props} isOpen />)
    expect(screen.getByRole("dialog")).toBe(document.getElementById(controlledId))
    expect(document.querySelectorAll("#mobile-drawer")).toHaveLength(1)

    rerender(<MobileMenu {...props} />)
    expect(document.getElementById(controlledId)).not.toBeVisible()
    expect(screen.queryByRole("dialog", { hidden: true })).not.toBeInTheDocument()
    expect(screen.queryByTestId("mobile-menu-backdrop")).not.toBeInTheDocument()
  })

  it("renders authenticated navigation and wires every drawer action", async () => {
    const user = userEvent.setup()
    const searchEvents: KeyboardEvent[] = []
    const onKeyDown = (event: KeyboardEvent) => searchEvents.push(event)
    window.addEventListener("keydown", onKeyDown)
    const { onClose, go } = renderMenu()
    const notificationsTrigger = document.createElement("button")
    notificationsTrigger.id = "global-notifications-btn"
    const notificationClick = vi.fn()
    notificationsTrigger.addEventListener("click", notificationClick)
    document.body.append(notificationsTrigger)

    const dialog = screen.getByRole("dialog", { name: "navigation:aria.mobileMenu" })
    expect(dialog).toHaveClass("h-dvh", "max-h-dvh")
    expect(dialog).toHaveAttribute("aria-describedby", "mobile-drawer-description")
    expect(dialog).toHaveAttribute("tabindex", "-1")
    const nav = screen.getByRole("navigation", { name: "navigation:aria.mobileMenu" })
    expect(nav.tagName).toBe("NAV")
    const list = screen.getByRole("list")
    expect(list.tagName).toBe("UL")
    expect(nav).toContainElement(list)
    expect(screen.getAllByRole("listitem")).toHaveLength(links.length)
    expect(screen.getByTestId("schedule-icon")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("data-active", "true")
    expect(document.getElementById("mobile-nav-link-home")).toBeInTheDocument()
    expect(document.getElementById("mobile-nav-link-schedule")).toBeInTheDocument()
    // A route view-transition overlay would take the next tap on the drawer.
    for (const link of screen.getAllByRole("link")) {
      expect(link).toHaveAttribute("data-view-transition", "false")
    }
    expect(
      screen.getByText(
        (content) => content === `© ${new Date().getFullYear()} navigation:brandName`
      )
    ).toBeInTheDocument()
    expect(translationState.useTranslation).toHaveBeenCalledWith(["navigation"])
    expect(swipeState.config).toEqual(
      expect.objectContaining({ direction: "right", threshold: 80, enabled: true })
    )
    expect(overlayState.setOverlayState).toHaveBeenCalledWith("mobile-drawer", {
      scrollLocked: true,
    })

    const backdrop = screen.getByTestId("mobile-menu-backdrop")
    expect(backdrop).toHaveAttribute("data-motion-initial", '{"opacity":0}')
    expect(backdrop).toHaveAttribute("data-motion-animate", '{"opacity":1}')
    expect(backdrop).toHaveAttribute("data-motion-transition", '{"duration":0.2}')
    expect(dialog).toHaveAttribute("data-motion-initial", '{"x":"100%"}')
    expect(dialog).toHaveAttribute("data-motion-animate", '{"x":12}')
    expect(dialog).toHaveAttribute(
      "data-motion-transition",
      '{"type":"spring","stiffness":300,"damping":28,"mass":0.8}'
    )
    expect(dialog).toHaveClass(
      "fixed",
      "inset-y-0",
      "right-0",
      "z-overlay",
      "border-l",
      "border-border-subtle",
      "bg-surface",
      "shadow-md"
    )
    expect(dialog.className).not.toMatch(/glass|backdrop-blur/)
    expect(backdrop.className).not.toMatch(/backdrop-blur/)
    const closeButtons = screen.getAllByRole("button", { name: "navigation:aria.closeMenu" })
    expect(closeButtons.at(-1)).toHaveAttribute("data-motion-while-tap", '{"scale":0.9}')
    expect(closeButtons.at(-1)).toHaveAttribute(
      "data-motion-transition",
      '{"type":"spring","stiffness":260,"damping":25,"mass":1}'
    )
    const separator = dialog.querySelector(".h-px.bg-border-subtle")
    expect(separator).toHaveAttribute("aria-hidden", "true")
    expect(dialog.querySelector("[style*='gradient']")).toBeNull()

    const navEntries = motionState.entries.filter(({ tag }) => tag === "li")
    expect(navEntries[0]?.props.initial).toEqual({ opacity: 0, x: 20 })
    expect(navEntries[0]?.props.animate).toEqual({ opacity: 1, x: 0 })
    expect(navEntries[0]?.props.transition).toEqual(
      expect.objectContaining({ delay: 0.05, type: "spring" })
    )
    expect(navEntries[1]?.props.transition).toEqual(
      expect.objectContaining({ delay: 0.08, type: "spring" })
    )
    expect(screen.getByRole("link", { name: "Home" })).not.toHaveAttribute("data-active")

    await user.click(screen.getByRole("button", { name: "profile-action" }))
    expect(go).toHaveBeenLastCalledWith("/settings", { tab: "account" })
    await user.click(screen.getByRole("button", { name: "settings-action" }))
    expect(go).toHaveBeenLastCalledWith("/settings", { tab: "general" })
    await user.click(screen.getByRole("button", { name: "notifications-action" }))
    expect(notificationClick).toHaveBeenCalledOnce()
    await user.click(screen.getByRole("button", { name: "search-action" }))
    await user.click(screen.getByRole("link", { name: "Schedule" }))

    expect(onClose).toHaveBeenCalledTimes(5)
    expect(searchEvents.some((event) => event.key === "k" && event.metaKey)).toBe(true)
    window.removeEventListener("keydown", onKeyDown)
    notificationsTrigger.remove()
  })

  it("closes from backdrop, close button, swipe, and Escape", async () => {
    const user = userEvent.setup()
    const { onClose } = renderMenu()

    await user.click(screen.getByTestId("mobile-menu-backdrop"))
    const closeButton = within(screen.getByRole("dialog")).getByRole("button", {
      name: "navigation:aria.closeMenu",
    })
    await user.click(closeButton)
    fireEvent.touchEnd(screen.getByRole("dialog"))
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))

    expect(onClose).toHaveBeenCalledTimes(4)
  })

  it("ignores Escape while the unauthenticated reduced-motion drawer is closed", () => {
    const { onClose } = renderMenu({
      isOpen: false,
      isAuth: false,
      user: null,
      prefersReducedMotion: true,
    })

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(onClose).not.toHaveBeenCalled()
  })

  it("keeps the profile private when a stale user object is supplied while signed out", () => {
    renderMenu({ isAuth: false, user })

    expect(screen.queryByRole("button", { name: "profile-action" })).not.toBeInTheDocument()
  })

  it("cleans up overlay state and keeps current callbacks across rerenders", () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const view = renderMenu({ onClose: firstClose })

    expect(overlayState.setOverlayState).toHaveBeenCalledWith("mobile-drawer", {
      scrollLocked: true,
    })
    view.rerender(
      <MobileMenu
        isOpen
        onClose={secondClose}
        menuLinks={links}
        isActive={(to) => to === "/dashboard"}
        go={vi.fn()}
        user={user}
        isAuth
        prefersReducedMotion={false}
      />
    )
    swipeState.config?.onSwipeClose()
    expect(secondClose).toHaveBeenCalledOnce()
    expect(firstClose).not.toHaveBeenCalled()

    view.rerender(
      <MobileMenu
        isOpen={false}
        onClose={secondClose}
        menuLinks={links}
        isActive={() => false}
        go={vi.fn()}
        user={null}
        isAuth={false}
        prefersReducedMotion={false}
      />
    )
    expect(overlayState.setOverlayState).toHaveBeenLastCalledWith("mobile-drawer", null)
    view.unmount()
    expect(overlayState.setOverlayState).toHaveBeenLastCalledWith("mobile-drawer", null)
  })

  it("uses reduced-motion-safe transitions and item/link semantics", () => {
    renderMenu({ prefersReducedMotion: true, isAuth: false, user: null })

    const backdrop = screen.getByTestId("mobile-menu-backdrop")
    expect(backdrop).toHaveAttribute("data-motion-transition", '{"duration":0}')
    const dialog = screen.getByRole("dialog", { name: "navigation:aria.mobileMenu" })
    expect(dialog).toHaveAttribute("data-motion-transition", '{"duration":0}')
    const closeButtons = screen.getAllByRole("button", { name: "navigation:aria.closeMenu" })
    expect(closeButtons.at(-1)).not.toHaveAttribute("data-motion-while-tap")
    const navEntries = motionState.entries.filter(({ tag }) => tag === "li")
    expect(navEntries[0]?.props.initial).toBe(false)
    expect(navEntries[0]?.props.transition).toEqual({ duration: 0 })
    expect(overlayState.setOverlayState).toHaveBeenCalledWith("mobile-drawer", {
      scrollLocked: true,
    })
  })

  it("does not throw when the global notifications trigger is absent", async () => {
    const user = userEvent.setup()
    const { onClose } = renderMenu({ isAuth: false, user: null })

    await user.click(screen.getByRole("button", { name: "notifications-action" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("renders the open unauthenticated drawer and respects a prevented Escape", () => {
    const { onClose } = renderMenu({ isAuth: false, user: null, prefersReducedMotion: true })

    expect(screen.getByRole("dialog", { name: "navigation:aria.mobileMenu" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "profile-action" })).not.toBeInTheDocument()

    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    event.preventDefault()
    window.dispatchEvent(event)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("clears the overlay both when closing and when an open drawer unmounts", () => {
    const view = renderMenu()

    expect(overlayState.setOverlayState).toHaveBeenNthCalledWith(1, "mobile-drawer", {
      scrollLocked: true,
    })

    view.rerender(
      <MobileMenu
        isOpen={false}
        onClose={vi.fn()}
        menuLinks={links}
        isActive={() => false}
        go={vi.fn()}
        user={null}
        isAuth={false}
        prefersReducedMotion={false}
      />
    )

    // The previous effect cleanup and the closed-state effect must both clear
    // the shared overlay; relying only on cleanup leaves stale state when the
    // drawer remains mounted in a closed state.
    expect(overlayState.setOverlayState).toHaveBeenNthCalledWith(2, "mobile-drawer", null)
    expect(overlayState.setOverlayState).toHaveBeenNthCalledWith(3, "mobile-drawer", null)

    overlayState.setOverlayState.mockClear()
    const openView = renderMenu()
    openView.unmount()
    expect(overlayState.setOverlayState).toHaveBeenCalledTimes(2)
    expect(overlayState.setOverlayState).toHaveBeenLastCalledWith("mobile-drawer", null)

    view.unmount()
  })

  it("removes the Escape listener on unmount and registers a keydown cleanup", () => {
    const removeEventListener = vi.spyOn(window, "removeEventListener")
    const { onClose, unmount } = renderMenu()

    unmount()

    expect(removeEventListener).toHaveBeenCalledWith("keydown", expect.any(Function))
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(onClose).not.toHaveBeenCalled()
    removeEventListener.mockRestore()
  })

  it("dispatches a bubbling Cmd+K event on document, where the search dialog listens", async () => {
    const user = userEvent.setup()
    const events: KeyboardEvent[] = []
    const listener = (event: KeyboardEvent) => {
      if (event.key === "k") events.push(event)
    }
    document.addEventListener("keydown", listener)

    renderMenu({ isAuth: false, user: null })
    await user.click(screen.getByRole("button", { name: "search-action" }))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ key: "k", metaKey: true, bubbles: true })
    expect(events[0]?.target).toBe(document)
    document.removeEventListener("keydown", listener)
  })

  it("exposes the drawer description, scrim semantics, safe width, and no accent gradient", () => {
    renderMenu({ isAuth: false, user: null })

    const backdrop = screen.getByTestId("mobile-menu-backdrop")
    expect(backdrop).toHaveAttribute("aria-label", "navigation:aria.closeMenu")
    expect(backdrop).toHaveAttribute("tabindex", "-1")

    const drawer = screen.getByRole("dialog", { name: "navigation:aria.mobileMenu" })
    expect(drawer).toHaveClass(
      "w-(--drawer-w)",
      "max-w-(--drawer-w-max)",
      "pt-[env(safe-area-inset-top,0px)]",
      "pr-[env(safe-area-inset-right,0px)]",
      "pb-[env(safe-area-inset-bottom,0px)]"
    )
    expect(screen.getByText("navigation:aria.mobileMenuDescription")).toBeInTheDocument()
    expect(document.querySelector('[style*="var(--drawer-accent-gradient)"]')).toBeNull()
  })

  it("clamps a negative swipe offset instead of translating the drawer left", () => {
    swipeState.dragOffset = -12
    renderMenu()

    expect(screen.getByRole("dialog")).toHaveAttribute("data-motion-animate", '{"x":0}')
  })

  it("keeps the reduced-motion close transition explicit", () => {
    renderMenu({ prefersReducedMotion: true, isAuth: false, user: null })

    const reducedTransitions = motionState.entries.filter(
      ({ tag, props }) => tag === "button" && props.transition !== undefined
    )
    expect(reducedTransitions.map(({ props }) => props.transition)).toEqual([
      { duration: 0 },
      { duration: 0 },
    ])
  })

  it("traps focus while open, ignores prevented Escape deactivation, closes on trap deactivation, and returns focus to opener", async () => {
    const user = userEvent.setup()
    const opener = document.createElement("button")
    opener.type = "button"
    opener.textContent = "Open menu"
    document.body.append(opener)

    try {
      const { onClose, props, rerender } = renderMenu({ isOpen: false })
      opener.focus()
      expect(opener).toHaveFocus()

      rerender(<MobileMenu {...props} isOpen />)
      const dialog = screen.getByRole("dialog", { name: "navigation:aria.mobileMenu" })
      await waitFor(() => expect(dialog).toContainElement(getActiveElement()))

      await user.tab()
      expect(dialog).toContainElement(getActiveElement())

      await user.tab({ shift: true })
      expect(dialog).toContainElement(getActiveElement())

      const preventedEscape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      })
      preventedEscape.preventDefault()
      dialog.dispatchEvent(preventedEscape)
      expect(onClose).not.toHaveBeenCalled()
      expect(dialog).toContainElement(getActiveElement())

      expect(trapState.lastTrap).toBeDefined()
      act(() => {
        trapState.lastTrap?.deactivate()
      })
      expect(onClose).toHaveBeenCalledOnce()

      rerender(<MobileMenu {...props} isOpen={false} />)
      await waitFor(() => expect(opener).toHaveFocus())
    } finally {
      opener.remove()
    }
  })
})
