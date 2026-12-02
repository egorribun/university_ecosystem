import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import type { User } from "@/types/User"
import { testUser } from "@/tests/mocks/handlers"

vi.mock("@/components/layout/MessengerButton", () => ({
  default: () => <span data-testid="messenger-button" />,
}))

vi.mock("@/components/feedback/NotificationsBell", () => ({
  default: () => <span data-testid="notifications-bell" />,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({
    alt,
    cacheV,
    className,
    srcRaw,
  }: {
    alt: string
    cacheV?: number
    className?: string
    srcRaw: string
  }) => (
    <img
      alt={alt}
      className={className}
      data-cache-v={cacheV === undefined ? "undefined" : String(cacheV)}
      data-testid="smart-image"
      src={srcRaw}
    />
  ),
}))

vi.mock("@/components/ui/Skeleton", () => ({
  Skeleton: ({ className }: { className?: string }) => (
    <div className={className} data-testid="skeleton" />
  ),
}))

import { UserMenu } from "@/components/navbar/UserMenu"

const t = (key: string, options?: { name: string }) => (options ? `${key}:${options.name}` : key)
const user = { ...testUser, full_name: "Ada Lovelace", avatar_url: null } as User

type RenderOverrides = Partial<{
  go: (to: string) => void
  onLogout: () => void
  isAuth: boolean
  isCompact: boolean
  loading: boolean
  prefersReducedMotion: boolean
  user: User | null
}>

const renderMenu = (overrides: RenderOverrides = {}) => {
  const go = overrides.go ?? vi.fn()
  const onLogout = overrides.onLogout ?? vi.fn()
  const view = render(
    <UserMenu
      go={go}
      onLogout={onLogout}
      isAuth={overrides.isAuth ?? true}
      loading={overrides.loading ?? false}
      prefersReducedMotion={overrides.prefersReducedMotion}
      t={t}
      user={overrides.user === undefined ? user : overrides.user}
      isCompact={overrides.isCompact}
    />
  )
  return { ...view, go, onLogout }
}

const trigger = () => screen.getByRole("button", { name: "navigation:aria.accountMenu" })

describe("UserMenu mutation contracts", () => {
  it("renders one avatar skeleton in both expanded and compact loading states", () => {
    const { rerender } = render(
      <UserMenu user={null} isAuth={false} loading go={vi.fn()} onLogout={vi.fn()} t={t} />
    )

    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true")
    expect(screen.getByLabelText("common:aria.loadingUserMenu")).toBeInTheDocument()
    expect(screen.getAllByTestId("skeleton")).toHaveLength(1)
    expect(screen.getByTestId("skeleton")).toHaveClass("h-9", "w-9", "rounded-full")
    expect(screen.getByRole("status")).toHaveClass("ml-3", "flex-1", "justify-end", "gap-3")

    rerender(
      <UserMenu
        user={null}
        isAuth={false}
        loading
        isCompact
        go={vi.fn()}
        onLogout={vi.fn()}
        t={t}
      />
    )
    expect(screen.getAllByTestId("skeleton")).toHaveLength(1)
    expect(screen.getByRole("status")).toHaveClass("ml-auto", "gap-2")
    expect(screen.getByRole("status")).not.toHaveClass("flex-1")
  })

  it.each([
    ["signed out", false, user],
    ["missing user", true, null],
  ])("does not render private actions when %s", (_label, isAuth, currentUser) => {
    const { container } = renderMenu({ isAuth, user: currentUser })

    expect(container).toBeEmptyDOMElement()
  })

  it("uses the first available avatar timestamp and falls through deterministically", () => {
    const { rerender } = renderMenu({
      user: {
        ...user,
        avatar_url: "https://example.test/avatar.png",
        avatar_updated_at: "123",
        avatar_version: 456,
        updated_at: "789",
      },
    })

    expect(screen.getByTestId("smart-image")).toHaveAttribute("data-cache-v", "123")

    rerender(
      <UserMenu
        go={vi.fn()}
        onLogout={vi.fn()}
        isAuth
        loading={false}
        t={t}
        user={{ ...user, avatar_url: "https://example.test/avatar.png", avatar_version: 456 }}
      />
    )
    expect(screen.getByTestId("smart-image")).toHaveAttribute("data-cache-v", "456")

    rerender(
      <UserMenu
        go={vi.fn()}
        onLogout={vi.fn()}
        isAuth
        loading={false}
        t={t}
        user={{ ...user, avatar_url: "https://example.test/avatar.png", updated_at: "789" }}
      />
    )
    expect(screen.getByTestId("smart-image")).toHaveAttribute("data-cache-v", "789")
  })

  it("selects the supplied avatar source or the canonical placeholder", () => {
    const { rerender } = renderMenu({
      user: { ...user, avatar_url: "https://example.test/avatar.png" },
    })

    expect(screen.getByTestId("smart-image")).toHaveAttribute(
      "src",
      "https://example.test/avatar.png"
    )

    rerender(
      <UserMenu
        go={vi.fn()}
        onLogout={vi.fn()}
        isAuth
        loading={false}
        t={t}
        user={{ ...user, avatar_url: "" }}
      />
    )
    expect(screen.getByTestId("smart-image")).toHaveAttribute("src", AVATAR_PLACEHOLDER_URL)
    expect(screen.getByTestId("smart-image")).toHaveAttribute("data-cache-v", "undefined")
  })

  it("names the account menu trigger and localizes the avatar for named and unnamed accounts", () => {
    const { rerender } = renderMenu()

    expect(trigger()).toHaveAttribute("aria-haspopup", "menu")
    expect(trigger()).toHaveAttribute("aria-expanded", "false")
    expect(trigger()).toHaveAttribute("id", "navbar-account-btn")
    expect(screen.getByAltText("navigation:aria.profileAvatarNamed:Ada Lovelace")).toBeVisible()

    rerender(
      <UserMenu
        go={vi.fn()}
        onLogout={vi.fn()}
        isAuth
        loading={false}
        t={t}
        user={{ ...user, full_name: "" }}
      />
    )
    expect(screen.getByAltText("navigation:aria.profileAvatar")).toBeInTheDocument()
  })

  it("routes Account and Settings through the navigator and signs out through the auth flow", async () => {
    const userActions = userEvent.setup()
    const { go, onLogout } = renderMenu()

    await userActions.click(trigger())
    expect(screen.getByRole("menu")).toHaveAttribute("id", "navbar-account-menu")
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "navigation:menu.account",
      "navigation:menu.settings",
      "navigation:menu.logout",
    ])
    await userActions.click(screen.getByRole("menuitem", { name: "navigation:menu.account" }))
    expect(go).toHaveBeenLastCalledWith("/settings", { tab: "account" })
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger()).toHaveFocus()

    await userActions.click(trigger())
    await userActions.click(screen.getByRole("menuitem", { name: "navigation:menu.settings" }))
    expect(go).toHaveBeenLastCalledWith("/settings", { tab: "general" })

    await userActions.click(trigger())
    await userActions.click(screen.getByRole("menuitem", { name: "navigation:menu.logout" }))
    expect(onLogout).toHaveBeenCalledOnce()
    expect(go).toHaveBeenCalledTimes(2)
  })

  it("shows the signed-in name and email above the items and describes the menu with them", async () => {
    const userActions = userEvent.setup()
    renderMenu()

    await userActions.click(trigger())
    const menu = screen.getByRole("menu")
    expect(menu).toHaveAccessibleDescription(`Ada Lovelace ${user.email}`)
    expect(screen.getByText("Ada Lovelace")).toHaveClass("font-medium", "text-text-primary")
    expect(screen.getByText(user.email)).toHaveClass("text-xs", "text-text-secondary")
    // The raised popover surface: the card colours in light, one slate step
    // above the cards (with its own border) in dark.
    expect(menu.parentElement).toHaveClass("w-64", "bg-(--bg-popover)", "border-(--border-popover)")
    expect(menu.parentElement).not.toHaveClass("bg-surface", "border-border-subtle")
    for (const item of screen.getAllByRole("menuitem")) {
      expect(item).toHaveClass("hover:bg-(--bg-popover-hover)")
    }
  })

  it("uses the full-size motion-friendly visual contract by default", () => {
    const { container } = renderMenu()
    const root = container.firstElementChild

    expect(root).toHaveClass(
      "ml-3",
      "flex-1",
      "justify-end",
      "gap-3",
      "duration-500",
      "ease-[var(--ease-premium)]"
    )
    expect(trigger().parentElement?.parentElement).toHaveClass("ml-2", "shrink-0")
    expect(trigger()).toHaveClass("h-11", "w-11", "shrink-0", "rounded-full")
    expect(screen.getByTestId("smart-image")).toHaveClass(
      "size-9",
      "object-cover",
      "pointer-events-none",
      "border-border-subtle"
    )
    // The settings gear and the name button moved into the account menu.
    expect(container.querySelector("#navbar-settings-btn")).toBeNull()
    expect(container.querySelector(".navbar-user-name")).toBeNull()
    expect(screen.getAllByRole("button")).toHaveLength(1)
  })

  it("uses compact reduced-motion geometry", () => {
    const { container } = renderMenu({ isCompact: true, prefersReducedMotion: true })
    const root = container.firstElementChild

    expect(root).toHaveClass("ml-auto", "gap-2", "duration-0")
    expect(root).not.toHaveClass("flex-1")
    expect(trigger().parentElement?.parentElement).toHaveClass("ml-1")
    expect(screen.getByTestId("smart-image")).toHaveClass("size-7")
    expect(trigger()).toHaveClass("h-11", "w-11")
  })
})

describe("AUD-104 account menu keyboard access", () => {
  it.each([
    ["expanded", false],
    ["compact", true],
  ] as const)("keeps the %s account menu operable from the keyboard", async (_label, isCompact) => {
    const userActions = userEvent.setup()
    const { onLogout } = renderMenu({ isCompact })

    trigger().focus()
    await userActions.keyboard("{ArrowDown}")
    expect(screen.getByRole("menuitem", { name: "navigation:menu.account" })).toHaveFocus()
    await userActions.keyboard("{End}")
    expect(screen.getByRole("menuitem", { name: "navigation:menu.logout" })).toHaveFocus()
    await userActions.keyboard("{Escape}")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger()).toHaveFocus()

    await userActions.keyboard("{ArrowUp}")
    expect(screen.getByRole("menuitem", { name: "navigation:menu.logout" })).toHaveFocus()
    await userActions.keyboard("{Enter}")
    expect(onLogout).toHaveBeenCalledOnce()
  })

  it("keeps navigation keys working after leaving compact mode", async () => {
    const userActions = userEvent.setup()
    const go = vi.fn()
    const { rerender } = renderMenu({ go, isCompact: true })

    rerender(
      <UserMenu
        go={go}
        onLogout={vi.fn()}
        isAuth
        isCompact={false}
        loading={false}
        t={t}
        user={user}
      />
    )

    trigger().focus()
    await userActions.keyboard("{Enter}")
    expect(screen.getByRole("menu")).toBeInTheDocument()
    await userActions.keyboard("{ArrowDown}")
    await userActions.keyboard("{ArrowDown}")
    expect(screen.getByRole("menuitem", { name: "navigation:menu.settings" })).toHaveFocus()
    await userActions.keyboard("{Enter}")
    expect(go).toHaveBeenCalledExactlyOnceWith("/settings", { tab: "general" })
  })
})
