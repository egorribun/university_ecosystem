/**
 * Render coverage tests (testing session 10) for the small, prop-driven navbar
 * pieces that prior sessions left untested: DesktopNav, NavbarLogo,
 * MobileDrawerProfile, MobileDrawerQuickActions, and UserMenu (loading /
 * unauthenticated / authenticated states). Mirrors the renderWithRouter +
 * stub-props pattern from NavbarOverflowMenu.test.tsx (session 9 template).
 */
import { act, fireEvent, screen } from "@testing-library/react"
import { useState } from "react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { Home, Calendar } from "lucide-react"
import type { TFunction } from "i18next"

// UserMenu's authed branch renders MessengerButton + NotificationsBell, which
// require MessengerProvider / notification context renderWithRouter doesn't
// supply. Stub them — the focus here is UserMenu's own auth-state markup.
vi.mock("@/components/layout/MessengerButton", () => ({
  default: () => <div data-testid="messenger-button" />,
}))
vi.mock("@/components/feedback/NotificationsBell", () => ({
  default: () => <div data-testid="notifications-bell" />,
}))

import { DesktopNav } from "@/components/navbar/DesktopNav"
import { NavbarLogo } from "@/components/navbar/NavbarLogo"
import { MobileDrawerProfile } from "@/components/navbar/MobileDrawerProfile"
import { MobileDrawerQuickActions } from "@/components/navbar/MobileDrawerQuickActions"
import { UserMenu } from "@/components/navbar/UserMenu"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { expectNoRouterNavigation } from "@/tests/helpers/expectNoRouterNavigation"
import { testUser } from "@/tests/mocks/handlers"
import type { NavigationItem } from "@/config/navigation"

const t = ((key: string) => key) as unknown as TFunction

const navItems: NavigationItem[] = [
  { to: "/", label: "Home", icon: Home },
  { to: "/news", label: "News", icon: Home },
  { to: "/events", label: "Events", icon: Calendar },
]

describe("DesktopNav", () => {
  it("renders a list item + premium link per nav entry", async () => {
    const scrollToTop = vi.fn()
    await renderWithRouter({
      ui: () => (
        <DesktopNav
          menuLinks={navItems}
          isActive={(to) => to === "/news"}
          isSameTarget={() => false}
          scrollToTop={scrollToTop}
          markScrollFromBottom={vi.fn()}
          prefersReducedMotion
          isCompact={false}
        />
      ),
      authProvider: false,
    })
    expect(screen.getByText("News")).toBeInTheDocument()
    expect(screen.getByText("Events")).toBeInTheDocument()
    expect(document.querySelector(".navbar-desktop-nav")).toBeInTheDocument()
    expect(document.querySelector(".navbar-desktop-nav")).toHaveClass("ml-(--space-8)", "gap-1")
    // active entry carries data-active.
    const newsLink = document.getElementById("navbar-link-news")
    expect(newsLink).toHaveAttribute("data-active", "true")
    expect(document.getElementById("navbar-link-home")).toBeInTheDocument()
    // Inactive entries expose no active state at all (not even "false").
    expect(document.getElementById("navbar-link-home")).not.toHaveAttribute("data-active")
    expect(screen.getByText("News").previousElementSibling).toHaveClass(
      "absolute",
      "inset-0",
      "opacity-0",
      "pointer-events-none"
    )
    await userEvent.click(screen.getByText("Home"))
    expect(scrollToTop).not.toHaveBeenCalled()
  })

  it("shows icon and label together in the expanded bar, collapsing to the icon only in the 1350-1439px band", async () => {
    await renderWithRouter({
      ui: () => (
        <DesktopNav
          menuLinks={navItems}
          isActive={() => false}
          isSameTarget={() => false}
          scrollToTop={vi.fn()}
          markScrollFromBottom={vi.fn()}
          prefersReducedMotion
          isCompact={false}
        />
      ),
      authProvider: false,
    })
    const label = screen.getByText("News")
    const icon = label.previousElementSibling

    // Outside the band the label is the visible content and the icon is hidden.
    expect(label).toHaveClass("whitespace-nowrap", "relative", "opacity-100")
    expect(label).not.toHaveClass("absolute", "opacity-0", "pointer-events-none")
    // Inside the band the label stays in the accessible name but is visually hidden,
    // and the icon takes its place as an interactive, visible glyph.
    expect(label).toHaveClass("min-[1350px]:max-[1439px]:sr-only")
    expect(icon).toHaveClass(
      "min-[1350px]:max-[1439px]:relative",
      "min-[1350px]:max-[1439px]:opacity-100",
      "min-[1350px]:max-[1439px]:pointer-events-auto"
    )
  })

  it("shows only the icon in the compact bar and hides the label without removing it", async () => {
    await renderWithRouter({
      ui: () => (
        <DesktopNav
          menuLinks={navItems}
          isActive={() => false}
          isSameTarget={() => false}
          scrollToTop={vi.fn()}
          markScrollFromBottom={vi.fn()}
          prefersReducedMotion
          isCompact
        />
      ),
      authProvider: false,
    })
    const icon = screen.getByText("News").previousElementSibling

    expect(icon).toHaveClass("flex", "items-center", "justify-center", "relative", "opacity-100")
    expect(icon).not.toHaveClass("absolute", "opacity-0", "pointer-events-none")
    expect(icon?.className).not.toContain("min-[1350px]")
    expect(screen.getByText("News").className).not.toContain("min-[1350px]")
  })

  it("scrolls to top instead of navigating when the link targets the current page", async () => {
    const scrollToTop = vi.fn()
    const { router } = await renderWithRouter({
      ui: () => (
        <DesktopNav
          menuLinks={navItems}
          isActive={() => false}
          isSameTarget={(to) => to === "/news"}
          scrollToTop={scrollToTop}
          markScrollFromBottom={vi.fn()}
          prefersReducedMotion
          isCompact
        />
      ),
      path: "/news",
      initialPath: "/news",
      authProvider: false,
    })
    expect(document.querySelector(".navbar-desktop-nav")).toHaveClass("ml-(--space-4)", "gap-0.5")
    const compactNews = screen.getByText("News")
    expect(compactNews).toHaveClass(
      "absolute",
      "inset-0",
      "flex",
      "items-center",
      "justify-center",
      "opacity-0",
      "pointer-events-none"
    )
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
    })
    expect(event.defaultPrevented).toBe(false)
    await expectNoRouterNavigation(router, () => {
      fireEvent(screen.getByRole("link", { name: "News" }), event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(scrollToTop).toHaveBeenCalledOnce()
    expect(scrollToTop).toHaveBeenCalledWith("auto")
  })

  it("uses smooth scrolling for a same-target link when motion is allowed", async () => {
    const scrollToTop = vi.fn()
    const { router } = await renderWithRouter({
      ui: () => (
        <DesktopNav
          menuLinks={navItems}
          isActive={() => false}
          isSameTarget={(to) => to === "/events"}
          scrollToTop={scrollToTop}
          markScrollFromBottom={vi.fn()}
          prefersReducedMotion={false}
          isCompact={false}
        />
      ),
      path: "/events",
      initialPath: "/events",
      authProvider: false,
    })

    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
    })
    expect(event.defaultPrevented).toBe(false)
    await expectNoRouterNavigation(router, () => {
      fireEvent(screen.getByRole("link", { name: "Events" }), event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(scrollToTop).toHaveBeenCalledOnce()
    expect(scrollToTop).toHaveBeenCalledWith("smooth")
  })

  it.each([
    { name: "Ctrl", init: { ctrlKey: true } },
    { name: "Meta", init: { metaKey: true } },
    { name: "Shift", init: { shiftKey: true } },
    { name: "Alt", init: { altKey: true } },
    { name: "middle-button", init: { button: 1 } },
    { name: "secondary-button", init: { button: 2 } },
  ])("preserves the default for a same-target $name click", async ({ init }) => {
    const scrollToTop = vi.fn()
    const { router } = await renderWithRouter({
      ui: () => (
        <DesktopNav
          menuLinks={navItems}
          isActive={(to) => to === "/"}
          isSameTarget={(to) => to === "/"}
          scrollToTop={scrollToTop}
          markScrollFromBottom={vi.fn()}
          prefersReducedMotion
          isCompact={false}
        />
      ),
      path: "/",
      initialPath: "/",
      authProvider: false,
    })
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ...init,
    })

    expect(event.defaultPrevented).toBe(false)
    await expectNoRouterNavigation(router, () => {
      fireEvent(screen.getByRole("link", { name: "Home" }), event)
    })

    expect(event.defaultPrevented).toBe(false)
    expect(scrollToTop).not.toHaveBeenCalled()
  })

  it("does not scroll for an already-cancelled same-target click", async () => {
    const scrollToTop = vi.fn()
    const { router } = await renderWithRouter({
      ui: () => (
        <DesktopNav
          menuLinks={navItems}
          isActive={(to) => to === "/"}
          isSameTarget={(to) => to === "/"}
          scrollToTop={scrollToTop}
          markScrollFromBottom={vi.fn()}
          prefersReducedMotion
          isCompact={false}
        />
      ),
      path: "/",
      initialPath: "/",
      authProvider: false,
    })
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
    })
    event.preventDefault()

    expect(event.defaultPrevented).toBe(true)
    await expectNoRouterNavigation(router, () => {
      fireEvent(screen.getByRole("link", { name: "Home" }), event)
    })

    expect(event.defaultPrevented).toBe(true)
    expect(scrollToTop).not.toHaveBeenCalled()
  })
})

describe("NavbarLogo", () => {
  it("renders the brand link to /dashboard with alt + brand name", async () => {
    const onLogoClick = vi.fn()
    await renderWithRouter({
      ui: () => (
        <NavbarLogo
          t={t}
          isMobile={false}
          isCompact={false}
          isPhone={false}
          prefersReducedMotion
          onLogoClick={onLogoClick}
          markScrollFromBottom={vi.fn()}
        />
      ),
      authProvider: false,
    })
    const link = document.getElementById("navbar-logo-link")
    expect(link).toHaveAttribute("href", "/dashboard")
    expect(screen.getByText("navigation:brandName")).toBeInTheDocument()
    expect(document.querySelector(".navbar-brand-name")).toBeInTheDocument()
    const logoSurface = screen.getByRole("img").parentElement
    expect(logoSurface).not.toHaveClass("hover:scale-105", "active:scale-95")
    // One light plate in both themes (no dark slate fill behind the navy mark).
    expect(logoSurface).toHaveClass("rounded-full", "bg-(--brand-mark-plate)")
    expect(logoSurface?.className).not.toMatch(/dark:bg-/u)
  })

  it("renders the roomy desktop spacing variant when expanded on a wide screen", async () => {
    await renderWithRouter({
      ui: () => (
        <NavbarLogo
          t={t}
          isMobile={false}
          isCompact={false}
          isPhone={false}
          prefersReducedMotion={false}
          onLogoClick={vi.fn()}
          markScrollFromBottom={vi.fn()}
        />
      ),
      authProvider: false,
    })

    const link = document.getElementById("navbar-logo-link")
    expect(link).toHaveClass("gap-3", "px-3", "py-1.5", "duration-500")
    expect(link).not.toHaveClass("gap-fluid-gap", "gap-0", "px-1", "py-1")
  })

  it("renders the tablet-mobile spacing variant", async () => {
    await renderWithRouter({
      ui: () => (
        <NavbarLogo
          t={t}
          isMobile
          isCompact={false}
          isPhone={false}
          prefersReducedMotion={false}
          onLogoClick={vi.fn()}
          markScrollFromBottom={vi.fn()}
        />
      ),
      authProvider: false,
    })

    expect(document.getElementById("navbar-logo-link")).toHaveClass("gap-fluid-gap")
  })

  it("keeps compact, phone and reduced-motion variants aligned with the image contract", async () => {
    let view = await renderWithRouter({
      ui: () => (
        <NavbarLogo
          t={t}
          isMobile={false}
          isCompact
          isPhone={false}
          prefersReducedMotion={false}
          onLogoClick={vi.fn()}
          markScrollFromBottom={vi.fn()}
        />
      ),
      authProvider: false,
    })

    const link = () => document.getElementById("navbar-logo-link")!
    const circle = () => link().firstElementChild!
    const image = () => screen.getByRole("img")
    expect(link()).toHaveClass(
      "gap-0",
      "px-1",
      "py-1",
      "duration-500",
      "ease-[var(--ease-premium)]"
    )
    expect(circle()).toHaveClass("w-8", "h-8", "hover:scale-105", "active:scale-95")
    expect(link().querySelector(".navbar-brand-name")).toHaveClass("max-w-0", "opacity-0")
    expect(image()).toHaveAttribute("alt", "navigation:brandAlt")
    expect(image()).toHaveAttribute("loading", "eager")
    expect(image()).toHaveAttribute("fetchpriority", "high")
    // The bundled logo has no width variants, so it carries no srcset or sizes.
    expect(image()).not.toHaveAttribute("srcset")
    expect(image()).not.toHaveAttribute("sizes")

    view.unmount()
    view = await renderWithRouter({
      ui: () => (
        <NavbarLogo
          t={t}
          isMobile={false}
          isCompact={false}
          isPhone
          prefersReducedMotion={false}
          onLogoClick={vi.fn()}
          markScrollFromBottom={vi.fn()}
        />
      ),
      authProvider: false,
    })
    expect(link()).toHaveClass("gap-0", "px-1", "py-1")
    expect(circle()).toHaveClass("w-(--nav-action-size)", "h-(--nav-action-size)")
    expect(link().querySelector(".navbar-brand-name")).toHaveClass("max-w-0", "opacity-0")

    view.unmount()
    await renderWithRouter({
      ui: () => (
        <NavbarLogo
          t={t}
          isMobile
          isCompact={false}
          isPhone={false}
          prefersReducedMotion
          onLogoClick={vi.fn()}
          markScrollFromBottom={vi.fn()}
        />
      ),
      authProvider: false,
    })
    expect(link()).toHaveClass("gap-fluid-gap", "px-3", "py-1.5", "duration-0")
    expect(circle()).toHaveClass("w-11", "h-11")
    expect(circle()).not.toHaveClass("hover:scale-105", "active:scale-95")
    expect(link().querySelector(".navbar-brand-name")).toHaveClass("max-w-40", "opacity-100")
  })
})

describe("MobileDrawerProfile", () => {
  it("renders name + role chip and fires onProfileClick", async () => {
    const onProfileClick = vi.fn()
    await renderWithRouter({
      ui: () => <MobileDrawerProfile user={testUser} onProfileClick={onProfileClick} t={t} />,
      authProvider: false,
    })
    expect(screen.getByText(testUser.full_name as string)).toBeInTheDocument()
    expect(screen.getByText("navigation:role.student")).toBeInTheDocument()
    const profileButton = screen.getByRole("button", {
      name: `navigation:menu.account: ${testUser.full_name}`,
    })
    // Flat surface: no gradient wash on the card and no gradient avatar ring.
    expect(profileButton).not.toHaveAttribute("style")
    expect(profileButton).toHaveClass("bg-transparent", "hover:bg-(--bg-surface-hover)")
    await userEvent.click(profileButton)
    expect(onProfileClick).toHaveBeenCalledOnce()
  })

  it("uses the placeholder avatar when the user has no avatar", async () => {
    await renderWithRouter({
      ui: () => (
        <MobileDrawerProfile
          user={{ ...testUser, avatar_url: null }}
          onProfileClick={vi.fn()}
          t={t}
        />
      ),
      authProvider: false,
    })
    expect(screen.getByRole("img", { name: testUser.full_name as string })).toHaveAttribute(
      "src",
      expect.stringContaining("default_avatar")
    )
  })

  it("busts the avatar cache when the user's avatar version changes", async () => {
    const withAvatar = { ...testUser, avatar_url: "https://cdn.example.test/me.png" }
    let setUser!: (user: typeof withAvatar & { avatar_version: number }) => void
    function Harness() {
      const [user, updateUser] = useState({ ...withAvatar, avatar_version: 100 })
      // eslint-disable-next-line react-compiler/react-compiler -- test harness exposes the state setter
      setUser = updateUser
      return <MobileDrawerProfile user={user} onProfileClick={vi.fn()} t={t} />
    }
    await renderWithRouter({ ui: Harness, authProvider: false })
    const avatar = () => screen.getByRole("img", { name: testUser.full_name as string })
    expect(avatar().getAttribute("src")).toContain("_v=100")

    act(() => setUser({ ...withAvatar, avatar_version: 200 }))

    expect(avatar().getAttribute("src")).toContain("_v=200")
  })

  it("shows the admin role label for admin users", async () => {
    await renderWithRouter({
      ui: () => (
        <MobileDrawerProfile user={{ ...testUser, role: "admin" }} onProfileClick={vi.fn()} t={t} />
      ),
      authProvider: false,
    })
    expect(screen.getByText("navigation:role.admin")).toBeInTheDocument()
  })

  it("shows the teacher role label for teaching staff", async () => {
    await renderWithRouter({
      ui: () => (
        <MobileDrawerProfile
          user={{ ...testUser, role: "teacher" }}
          onProfileClick={vi.fn()}
          t={t}
        />
      ),
      authProvider: false,
    })
    expect(screen.getByText("navigation:role.teacher")).toBeInTheDocument()
  })

  it("uses an avatar URL and the translated alt fallback when the name is empty", async () => {
    const firstAvatar = "2026-08-04T12:00:00Z"
    await renderWithRouter({
      ui: () => (
        <MobileDrawerProfile
          user={{
            ...testUser,
            full_name: "",
            role: undefined,
            avatar_url: "https://example.test/avatar.png",
            avatar_updated_at: firstAvatar,
          }}
          onProfileClick={vi.fn()}
          t={t}
        />
      ),
      authProvider: false,
    })
    const image = screen.getByAltText("navigation:aria.profileAvatar")
    expect(image).toHaveAttribute("src", expect.stringContaining(`_v=${Date.parse(firstAvatar)}`))
    expect(image.previousElementSibling).toBeNull()
    expect(screen.getByRole("button", { name: "navigation:menu.account" })).toBeInTheDocument()
  })

  it("updates avatar cache metadata when user timestamps change", async () => {
    const firstVersion = "2026-08-04T12:00:00Z"
    const secondVersion = 42
    const view = await renderWithRouter({
      ui: () => (
        <MobileDrawerProfile
          user={{
            ...testUser,
            avatar_url: "https://example.test/avatar.png",
            avatar_updated_at: firstVersion,
          }}
          onProfileClick={vi.fn()}
          t={t}
        />
      ),
      authProvider: false,
    })
    expect(screen.getByRole("img")).toHaveAttribute(
      "src",
      expect.stringContaining(`_v=${Date.parse(firstVersion)}`)
    )

    view.rerender(
      <MobileDrawerProfile
        user={{
          ...testUser,
          avatar_url: "https://example.test/avatar.png",
          avatar_updated_at: undefined,
          avatar_version: secondVersion,
        }}
        onProfileClick={vi.fn()}
        t={t}
      />
    )
    expect(screen.getByRole("img")).toHaveAttribute(
      "src",
      expect.stringContaining(`_v=${secondVersion}`)
    )
  })
})

describe("MobileDrawerQuickActions", () => {
  it("renders the 3 quick-action buttons and wires their handlers", async () => {
    const onSearch = vi.fn()
    const onNotifications = vi.fn()
    const onSettings = vi.fn()
    await renderWithRouter({
      ui: () => (
        <MobileDrawerQuickActions
          onSearch={onSearch}
          onNotifications={onNotifications}
          onSettings={onSettings}
          prefersReducedMotion
          t={(key) => key}
        />
      ),
      authProvider: false,
    })
    const searchButton = screen.getByRole("button", { name: "navigation:menu.search" })
    const notificationButton = screen.getByRole("button", {
      name: "navigation:menu.notifications",
    })
    const settingsButton = screen.getByRole("button", { name: "navigation:menu.settings" })
    for (const button of [searchButton, notificationButton, settingsButton]) {
      expect(button).toHaveClass(
        "flex",
        "flex-col",
        "items-center",
        "justify-center",
        "gap-1",
        "rounded-xl",
        "border-border-subtle",
        "bg-surface",
        "cursor-pointer",
        "duration-0"
      )
      expect(button.querySelector("span")).not.toHaveAttribute("style")
      expect(button.querySelector("span")).toHaveClass("text-(--text-secondary)")
    }
    await userEvent.click(searchButton)
    await userEvent.click(notificationButton)
    await userEvent.click(settingsButton)
    expect(onSearch).toHaveBeenCalledOnce()
    expect(onNotifications).toHaveBeenCalledOnce()
    expect(onSettings).toHaveBeenCalledOnce()
  })

  it("keeps a flat colour transition without a press scale when motion is enabled", async () => {
    await renderWithRouter({
      ui: () => (
        <MobileDrawerQuickActions
          onSearch={vi.fn()}
          onNotifications={vi.fn()}
          onSettings={vi.fn()}
          prefersReducedMotion={false}
          t={(key) => key}
        />
      ),
      authProvider: false,
    })
    const buttons = screen.getAllByRole("button")
    for (const button of buttons) {
      expect(button).toHaveClass("duration-200", "transition-colors")
      expect(button).not.toHaveClass("active:scale-[0.97]")
      expect(button).not.toHaveClass("duration-0")
    }
  })
})

describe("UserMenu", () => {
  const plainT = (key: string) => key

  it("renders the loading skeleton when loading", async () => {
    await renderWithRouter({
      ui: () => (
        <UserMenu user={null} isAuth={false} loading go={vi.fn()} onLogout={vi.fn()} t={plainT} />
      ),
    })
    expect(screen.getByLabelText("common:aria.loadingUserMenu")).toBeInTheDocument()
  })

  it("renders the authenticated account menu + routes Account and Settings", async () => {
    const go = vi.fn()
    const onLogout = vi.fn()
    await renderWithRouter({
      ui: () => (
        <UserMenu user={testUser} isAuth loading={false} go={go} onLogout={onLogout} t={plainT} />
      ),
    })
    const accountButton = screen.getByRole("button", { name: "navigation:aria.accountMenu" })
    expect(document.querySelector(".navbar-user-name")).toBeNull()
    expect(document.querySelector("#navbar-settings-btn")).toBeNull()
    expect(accountButton).toHaveClass("h-11", "w-11")
    await userEvent.click(accountButton)
    expect(screen.getByText(testUser.full_name as string)).toBeInTheDocument()
    await userEvent.click(screen.getByRole("menuitem", { name: "navigation:menu.account" }))
    expect(go).toHaveBeenCalledWith("/settings", { tab: "account" })
    await userEvent.click(accountButton)
    await userEvent.click(screen.getByRole("menuitem", { name: "navigation:menu.settings" }))
    expect(go).toHaveBeenLastCalledWith("/settings", { tab: "general" })
    await userEvent.click(accountButton)
    await userEvent.click(screen.getByRole("menuitem", { name: "navigation:menu.logout" }))
    expect(onLogout).toHaveBeenCalledOnce()
  })

  it("renders nothing for a settled unauthenticated state", async () => {
    const { container } = await renderWithRouter({
      ui: () => (
        <UserMenu
          user={null}
          isAuth={false}
          loading={false}
          go={vi.fn()}
          onLogout={vi.fn()}
          t={plainT}
        />
      ),
    })
    expect(container).toBeEmptyDOMElement()
  })

  it("passes avatar URL cache metadata through the authenticated account menu", async () => {
    await renderWithRouter({
      ui: () => (
        <UserMenu
          user={{
            ...testUser,
            avatar_url: "https://example.test/avatar.png",
            avatar_updated_at: "2026-08-04T12:00:00Z",
          }}
          isAuth
          loading={false}
          go={vi.fn()}
          onLogout={vi.fn()}
          t={plainT}
        />
      ),
    })
    expect(screen.getByAltText("navigation:aria.profileAvatarNamed")).toHaveAttribute(
      "src",
      expect.stringContaining(`_v=${Date.parse("2026-08-04T12:00:00Z")}`)
    )
  })

  it("renders the compact reduced-motion variant", async () => {
    await renderWithRouter({
      ui: () => (
        <UserMenu
          user={testUser}
          isAuth
          loading={false}
          go={vi.fn()}
          onLogout={vi.fn()}
          t={plainT}
          isCompact
          prefersReducedMotion
        />
      ),
    })

    const accountButton = screen.getByRole("button", { name: "navigation:aria.accountMenu" })
    expect(screen.getByAltText("navigation:aria.profileAvatarNamed")).toHaveClass("size-7")
    expect(accountButton.closest(".ml-auto")).toHaveClass("duration-0", "gap-2")
    expect(accountButton).toHaveClass("h-11", "w-11")
  })
})
