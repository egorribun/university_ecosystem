import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { axe } from "jest-axe"

import { DEFAULT_SETTINGS_TAB, SETTINGS_TAB } from "@/features/settings/schema"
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
