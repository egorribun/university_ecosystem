import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  AccountMenu,
  AccountMenuIdentity,
  type AccountMenuTranslate,
} from "@/components/navbar/AccountMenu"
import { createI18nInstance } from "@/i18n/config"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { testUser } from "@/tests/mocks/handlers"
import type { User } from "@/types/User"

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt }: { alt?: string }) => <img alt={alt ?? ""} />,
}))

const i18n = createI18nInstance("en")
const translate: AccountMenuTranslate = (key: string, options?: { name: string }) =>
  options ? i18n.t(key, options) : i18n.t(key)

describe("AccountMenu identity header edge cases", () => {
  beforeEach(() => {
    useLogoutNoticeStore.setState({ pending: false, failed: false })
  })

  it("renders identity when a partial hydrated profile omits email", () => {
    const partialUser: User = { ...testUser, full_name: "Ada Lovelace" }
    Reflect.deleteProperty(partialUser, "email")

    render(<AccountMenuIdentity user={partialUser} />)

    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument()
  })

  it("describes the open account menu by name when email is omitted", async () => {
    const user = userEvent.setup()
    const partialUser: User = { ...testUser, full_name: "Ada Lovelace" }
    Reflect.deleteProperty(partialUser, "email")

    render(<AccountMenu user={partialUser} go={vi.fn()} onLogout={vi.fn()} t={translate} />)

    await user.click(screen.getByRole("button", { name: "Account menu" }))

    expect(screen.getByRole("menu")).toHaveAccessibleDescription("Ada Lovelace")
  })

  it.each([
    ["whitespace-only name", { full_name: "   ", email: "" }],
    ["whitespace-only email", { full_name: "", email: "   " }],
  ] as const)("omits the menu header for %s", async (_label, identity) => {
    const user = userEvent.setup()
    render(
      <AccountMenu
        user={{ ...testUser, ...identity }}
        go={vi.fn()}
        onLogout={vi.fn()}
        t={translate}
      />
    )

    await user.click(screen.getByRole("button", { name: "Account menu" }))

    expect(screen.getByRole("menu")).not.toHaveAttribute("aria-describedby")
  })
})
