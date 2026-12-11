import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { axe } from "jest-axe"

import { DEFAULT_SETTINGS_TAB, SETTINGS_TAB } from "@/features/settings/schema"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { testUser } from "@/tests/mocks/handlers"
import type { User } from "@/types/User"

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, className }: { alt: string; className?: string }) => (
    <img alt={alt} className={className} data-testid="account-avatar" />
  ),
}))

import {
  ACCOUNT_MENU_ID,
  ACCOUNT_MENU_TARGETS,
  ACCOUNT_MENU_TRIGGER_ID,
  AccountMenu,
  AccountMenuIdentity,
} from "@/components/navbar/AccountMenu"

const t = (key: string, options?: { name: string }) => (options ? `${key}:${options.name}` : key)

const renderAccountMenu = (user: User, avatarClassName?: string) => {
  const go = vi.fn()
  const onLogout = vi.fn()
  const view = render(
    <AccountMenu user={user} go={go} onLogout={onLogout} t={t} avatarClassName={avatarClassName} />
  )
  return { ...view, go, onLogout }
}

describe("AccountMenu", () => {
  beforeEach(() => {
    useLogoutNoticeStore.setState({ pending: false, failed: false })
  })

  it("opens Account, Settings and Sign out from the avatar trigger", async () => {
    const actions = userEvent.setup()
    const { go, onLogout } = renderAccountMenu(testUser)
    const trigger = screen.getByRole("button", { name: "navigation:aria.accountMenu" })

    expect(trigger).toHaveAttribute("id", ACCOUNT_MENU_TRIGGER_ID)
    expect(trigger).toHaveAttribute("aria-haspopup", "menu")
    expect(screen.getByTestId("account-avatar")).toHaveClass("size-9", "rounded-full")

    await actions.click(trigger)
    expect(screen.getByRole("menu")).toHaveAttribute("id", ACCOUNT_MENU_ID)
    expect(screen.getByRole("menu")).toHaveAttribute("aria-labelledby", ACCOUNT_MENU_TRIGGER_ID)
    await actions.click(screen.getByRole("menuitem", { name: "navigation:menu.account" }))
    await actions.click(trigger)
    await actions.click(screen.getByRole("menuitem", { name: "navigation:menu.settings" }))
    await actions.click(trigger)
    await actions.click(screen.getByRole("menuitem", { name: "navigation:menu.logout" }))

    // Account is the default Settings tab; Settings opens the General tab.
    expect(go.mock.calls).toEqual([
      ["/settings", { tab: "account" }],
      ["/settings", { tab: "general" }],
    ])
    expect(ACCOUNT_MENU_TARGETS).toEqual({
      account: { to: "/settings", search: { tab: "account" } },
      settings: { to: "/settings", search: { tab: "general" } },
    })
    // The literals are the Settings route's tab ids; Account is its default tab.
    expect(ACCOUNT_MENU_TARGETS.account.search.tab).toBe(SETTINGS_TAB.ACCOUNT)
    expect(ACCOUNT_MENU_TARGETS.account.search.tab).toBe(DEFAULT_SETTINGS_TAB)
    expect(ACCOUNT_MENU_TARGETS.settings.search.tab).toBe(SETTINGS_TAB.GENERAL)
    expect(onLogout).toHaveBeenCalledOnce()
  })

  it("has no axe violations while open with the identity header", async () => {
    const actions = userEvent.setup()
    const { container } = renderAccountMenu(testUser)
    await actions.click(screen.getByRole("button", { name: "navigation:aria.accountMenu" }))

    expect(await axe(container)).toHaveNoViolations()
  })

  it.each([
    [
      "name and email",
      { full_name: "Ada Lovelace", email: "ada@example.test" },
      "Ada Lovelace ada@example.test",
    ],
    ["email only", { full_name: "  ", email: "ada@example.test" }, "ada@example.test"],
    ["name only", { full_name: "Ada Lovelace", email: "" }, "Ada Lovelace"],
  ] as const)("describes the menu with the %s", async (_label, identity, description) => {
    const actions = userEvent.setup()
    renderAccountMenu({ ...testUser, ...identity })

    await actions.click(screen.getByRole("button", { name: "navigation:aria.accountMenu" }))

    expect(screen.getByRole("menu")).toHaveAccessibleDescription(description)
  })

  it("omits the header when the account has neither a name nor an email", async () => {
    const actions = userEvent.setup()
    renderAccountMenu({ ...testUser, full_name: null, email: "" }, "size-8")

    expect(screen.getByAltText("navigation:aria.profileAvatar")).toHaveClass("size-8")
    await actions.click(screen.getByRole("button", { name: "navigation:aria.accountMenu" }))

    expect(screen.getByRole("menu")).not.toHaveAttribute("aria-describedby")
    expect(screen.getByRole("menu")).toHaveClass("absolute", "w-64")
  })

  it("keeps the arrow-focused item when the profile replaces the SSR role stub", async () => {
    // A hydrated page renders the role-only SSR auth stub until /users/me
    // resolves. The live smoke opened the menu with ArrowDown in that window;
    // the identity header then appeared and the focused item was remounted.
    const actions = userEvent.setup()
    const ssrRoleStub = { role: "student" } as User
    const go = vi.fn()
    const onLogout = vi.fn()
    const { rerender } = render(
      <AccountMenu user={ssrRoleStub} go={go} onLogout={onLogout} t={t} />
    )
    const trigger = screen.getByRole("button", { name: "navigation:aria.accountMenu" })

    trigger.focus()
    await actions.keyboard("{ArrowDown}")
    const menu = screen.getByRole("menu")
    const accountItem = screen.getByRole("menuitem", { name: "navigation:menu.account" })
    expect(accountItem).toHaveFocus()
    expect(menu).not.toHaveAttribute("aria-describedby")

    rerender(
      <AccountMenu
        user={{ ...testUser, full_name: "Ada Lovelace", email: "ada@example.test" }}
        go={go}
        onLogout={onLogout}
        t={t}
      />
    )

    // The live assertion: the menu is open and described, Account keeps focus.
    expect(screen.getByRole("menu")).toHaveAccessibleDescription("Ada Lovelace ada@example.test")
    expect(screen.getByRole("menuitem", { name: "navigation:menu.account" })).toHaveFocus()
    expect(screen.getByRole("menuitem", { name: "navigation:menu.account" })).toBe(accountItem)
    expect(screen.getByRole("menu")).toBe(menu)
    await actions.keyboard("{ArrowDown}")
    expect(screen.getByRole("menuitem", { name: "navigation:menu.settings" })).toHaveFocus()
  })

  it("keeps Sign out disabled while a sign-out is in flight", async () => {
    const actions = userEvent.setup()
    useLogoutNoticeStore.setState({ pending: true })
    const { onLogout } = renderAccountMenu(testUser)
    await actions.click(screen.getByRole("button", { name: "navigation:aria.accountMenu" }))

    const signOut = screen.getByRole("menuitem", { name: "navigation:menu.logout" })
    expect(signOut).toBeDisabled()
    await actions.click(signOut)
    expect(onLogout).not.toHaveBeenCalled()

    act(() => useLogoutNoticeStore.setState({ pending: false }))
    expect(signOut).toBeEnabled()
  })

  it("reports a sign-out that did not finish for a while", () => {
    vi.useFakeTimers()
    try {
      useLogoutNoticeStore.setState({ failed: true })
      renderAccountMenu(testUser)
      const toast = () => screen.queryByText("navigation:menu.logoutFailed", { ignore: ".sr-only" })

      expect(toast()).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(5_999))
      expect(toast()).toBeInTheDocument()

      act(() => vi.advanceTimersByTime(1))
      expect(toast()).not.toBeInTheDocument()
      expect(useLogoutNoticeStore.getState().failed).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("announces a failed sign-out from a live region mounted before it", () => {
    const { container } = renderAccountMenu(testUser)
    const regions = container.querySelectorAll("[aria-live]")
    expect(regions).toHaveLength(1)
    const region = regions[0]!
    expect(region).toHaveAttribute("aria-live", "polite")
    expect(region.textContent).toBe("")

    act(() => useLogoutNoticeStore.setState({ failed: true }))
    expect(region.textContent).toBe("navigation:menu.logoutFailed")
    expect(container.querySelectorAll("[aria-live]")).toHaveLength(1)
  })

  it("names the avatar after the signed-in user", () => {
    renderAccountMenu({ ...testUser, full_name: "Ada Lovelace" })

    expect(screen.getByAltText("navigation:aria.profileAvatarNamed:Ada Lovelace")).toBeVisible()
  })
})

describe("AccountMenuIdentity", () => {
  it("renders nothing without a name or an email", () => {
    const { container } = render(<AccountMenuIdentity user={{ full_name: " ", email: " " }} />)

    expect(container).toBeEmptyDOMElement()
  })

  it("truncates long identities on one line each", () => {
    render(<AccountMenuIdentity user={{ full_name: "Ada Lovelace", email: "ada@example.test" }} />)

    expect(screen.getByText("Ada Lovelace")).toHaveClass("truncate", "font-medium")
    expect(screen.getByText("ada@example.test")).toHaveClass("truncate", "text-xs")
  })
})
