import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

const LABELS: Record<string, string> = {
  "news:aria.cardActions": "Card actions",
  "common:buttons.edit": "Edit",
  "common:buttons.delete": "Delete",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => LABELS[key] ?? key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { NewsCardActions } from "@/components/news/NewsCardActions"

describe("NewsCardActions marker attributes", () => {
  it("exposes explicit true marker attributes on the menu trigger and opened menu", async () => {
    const user = userEvent.setup()
    render(<NewsCardActions id="item-1" onEdit={vi.fn()} onDelete={vi.fn()} />)

    const trigger = screen.getByRole("button", { name: "Card actions" })
    expect(trigger).toHaveAttribute("data-news-card-menu-button", "true")

    await user.click(trigger)

    const menu = screen.getByRole("menu")
    expect(menu).toHaveAttribute("data-news-card-menu", "true")
  })
})
