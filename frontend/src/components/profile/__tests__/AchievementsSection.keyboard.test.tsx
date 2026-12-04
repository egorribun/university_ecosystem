import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { AchievementsSection } from "@/components/profile/AchievementsSection"

describe("AchievementsSection keyboard access", () => {
  it("keeps each achievement heading navigable and activates its native action once", async () => {
    const user = userEvent.setup()
    const achievement = { key: "first", name: "Dean's list" }
    const onAchievementClick = vi.fn()
    render(
      <AchievementsSection achievements={[achievement]} onAchievementClick={onAchievementClick} />
    )

    const heading = screen.getByRole("heading", { level: 3, name: "Dean's list" })
    const button = within(heading).getByRole("button", { name: "Dean's list" })
    expect(button.tagName).toBe("BUTTON")
    // A 44px target (20px line + 12px padding each side) whose padding is
    // taken back out of the flow, so the organizer line sits right under it.
    expect(button).toHaveClass("focus-visible:ring-2", "py-3", "-my-3", "min-w-11")
    expect(button).not.toHaveClass("min-h-11")
    expect(button.closest("li")).toHaveClass("gap-1", "py-4")

    await user.tab()
    expect(button).toHaveFocus()

    await user.keyboard("{Enter}")
    expect(onAchievementClick).toHaveBeenCalledTimes(1)
    expect(onAchievementClick).toHaveBeenCalledWith(achievement)

    onAchievementClick.mockClear()
    await user.keyboard(" ")
    expect(onAchievementClick).toHaveBeenCalledTimes(1)
    expect(onAchievementClick).toHaveBeenCalledWith(achievement)

    onAchievementClick.mockClear()
    await user.click(button)
    expect(onAchievementClick).toHaveBeenCalledTimes(1)
    expect(onAchievementClick).toHaveBeenCalledWith(achievement)
  })

  it("describes each achievement action with its issuer", async () => {
    const user = userEvent.setup()
    const achievement = {
      key: "community",
      name: "Community Research",
      issuer: "Northbridge University",
    }
    const onAchievementClick = vi.fn()
    render(
      <AchievementsSection achievements={[achievement]} onAchievementClick={onAchievementClick} />
    )

    const button = screen.getByRole("button", { name: "Community Research" })
    expect(button).toHaveAccessibleDescription("Northbridge University")
    await user.click(screen.getByText("Northbridge University"))
    expect(onAchievementClick).not.toHaveBeenCalled()

    await user.click(button)
    expect(onAchievementClick).toHaveBeenCalledTimes(1)
    expect(onAchievementClick).toHaveBeenCalledWith(achievement)
  })
})
