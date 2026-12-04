import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { testUser } from "@/tests/mocks/handlers"
import { UserMenu } from "../UserMenu"

vi.mock("@/components/layout/MessengerButton", () => ({ default: () => <button>Messages</button> }))
vi.mock("@/components/feedback/NotificationsBell", () => ({
  default: () => <button>Alerts</button>,
}))
vi.mock("@/components/media/SmartImage", () => ({ default: () => <span /> }))

const t = (key: string) => key

// The header shows only the 44px avatar trigger at every width; the user's
// identity lives in the account menu, so long names never squeeze the nav.
describe("UserMenu available-width identity", () => {
  it.each([
    "Al",
    "Тест Студентов",
    "Alexandra Catherine Montgomery-Wellington",
    "Александра Екатерина Константинопольская",
    "A".repeat(120),
  ])("keeps the complete identity in the account menu for %s", async (full_name) => {
    const go = vi.fn()
    const { container, rerender } = render(
      <UserMenu
        user={{ ...testUser, full_name }}
        isAuth
        loading={false}
        go={go}
        onLogout={vi.fn()}
        t={t}
      />
    )
    expect(container.firstElementChild).not.toHaveClass("@container/profile-actions")
    expect(screen.queryByText(full_name)).not.toBeInTheDocument()
    const trigger = screen.getByRole("button", { name: "navigation:aria.accountMenu" })
    expect(trigger).toHaveClass("h-11", "w-11", "shrink-0")

    await userEvent.click(trigger)
    expect(screen.getByText(full_name)).toHaveClass("truncate")
    expect(screen.getByText(testUser.email)).toHaveClass("truncate")
    expect(screen.getByRole("menu")).toHaveAccessibleDescription(`${full_name} ${testUser.email}`)
    await userEvent.click(screen.getByRole("menuitem", { name: "navigation:menu.account" }))
    expect(go).toHaveBeenCalledExactlyOnceWith("/settings", { tab: "account" })

    rerender(
      <UserMenu
        user={{ ...testUser, full_name }}
        isAuth
        loading={false}
        go={go}
        onLogout={vi.fn()}
        t={t}
        isCompact
      />
    )
    expect(trigger).toBeEnabled()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
  })

  it("shows only the email when the name is empty", async () => {
    render(
      <UserMenu
        user={{ ...testUser, full_name: "" }}
        isAuth
        loading={false}
        go={vi.fn()}
        onLogout={vi.fn()}
        t={t}
      />
    )
    const trigger = screen.getByRole("button", { name: "navigation:aria.accountMenu" })
    expect(trigger).toBeEnabled()
    await userEvent.click(trigger)
    expect(screen.getByRole("menu")).toHaveAccessibleDescription(testUser.email)
  })
})
