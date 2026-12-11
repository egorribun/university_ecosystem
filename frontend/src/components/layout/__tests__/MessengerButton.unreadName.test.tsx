import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"

import i18n from "@/i18n/config"
import MessengerButton from "../MessengerButton"

const mocks = vi.hoisted(() => ({ unreadCount: 0 }))

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/contexts/MessengerContextCore", () => ({
  useMessenger: () => ({ unreadCount: mocks.unreadCount }),
}))

// setupTests unmounts every tree before it restores the English locale.
afterEach(() => {
  mocks.unreadCount = 0
})

describe("MessengerButton unread name", () => {
  // The name holds the badge's visible count (WCAG 2.5.3 Label in Name): the
  // static "Open messenger" name failed axe's label-content-name-mismatch.
  it.each([
    ["en", 3, "3", "Open messenger: 3 unread"],
    ["en", 99, "99", "Open messenger: 99 unread"],
    ["en", 160, "99+", "Open messenger: 99+ unread"],
    ["ru", 1, "1", "Открыть мессенджер: 1 непрочитанное"],
    ["ru", 3, "3", "Открыть мессенджер: 3 непрочитанных"],
    ["ru", 21, "21", "Открыть мессенджер: 21 непрочитанное"],
    ["ru", 160, "99+", "Открыть мессенджер: 99+ непрочитанных"],
  ] as const)(
    "names %s with %i unread as the badge shows it",
    async (language, count, shown, name) => {
      await i18n.changeLanguage(language)
      mocks.unreadCount = count
      render(<MessengerButton />)

      const button = screen.getByRole("button", { name })
      expect(button).toHaveTextContent(shown)
      expect(button.textContent).toBe(shown)
      expect(name).toContain(button.textContent)
    }
  )

  it("names the button without a count when every chat is read", async () => {
    await i18n.changeLanguage("ru")
    render(<MessengerButton />)
    expect(screen.getByRole("button", { name: "Открыть мессенджер" })).toHaveTextContent("")
  })
})
