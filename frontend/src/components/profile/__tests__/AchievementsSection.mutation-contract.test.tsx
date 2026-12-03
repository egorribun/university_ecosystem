import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

const translationState = vi.hoisted(() => ({ namespaces: [] as unknown[] }))

vi.mock("react-i18next", () => ({
  useTranslation: (namespaces: unknown) => {
    translationState.namespaces.push(namespaces)
    return {
      t: (key: string) => key,
      i18n: { language: "en", changeLanguage: () => Promise.resolve() },
    }
  },
}))

vi.mock("@/components/settings", () => ({
  SectionCard: ({ children, ...props }: { children?: React.ReactNode }) => (
    <section {...props}>{children}</section>
  ),
  SectionTitle: ({ children, ...props }: { children?: React.ReactNode }) => (
    <h2 {...props}>{children}</h2>
  ),
}))

import { AchievementsSection } from "@/components/profile/AchievementsSection"

describe("AchievementsSection mutation contracts", () => {
  beforeEach(() => {
    translationState.namespaces = []
  })

  it("omits the section for an empty collection", () => {
    const { container } = render(
      <AchievementsSection achievements={[]} onAchievementClick={vi.fn()} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("keeps heading, list structure, issuer fallback, and click semantics exact", async () => {
    const user = userEvent.setup()
    const onAchievementClick = vi.fn()
    const first = { key: "first", name: "Dean's list", issuer: "Academic Board" }
    const second = { key: "second", name: "Research award", issuer: "" }
    render(
      <AchievementsSection achievements={[first, second]} onAchievementClick={onAchievementClick} />
    )

    expect(translationState.namespaces).toContainEqual(["profile"])
    const section = screen.getByRole("region", { name: "profile:sections.achievements" })
    expect(
      screen.getByRole("heading", { level: 2, name: "profile:sections.achievements" })
    ).toBeInTheDocument()
    expect(screen.getByText("Academic Board")).toBeInTheDocument()
    expect(screen.getByText("profile:fields.achievementIssuerFallback")).toBeInTheDocument()
    expect(screen.getByText("Research award")).toBeInTheDocument()

    const items = section.querySelectorAll("li")
    expect(items).toHaveLength(2)
    expect(section.querySelector("ul")).toHaveClass("divide-y", "divide-border-subtle")
    expect(screen.getByRole("button", { name: "Research award" })).toHaveAccessibleDescription(
      "profile:fields.achievementIssuerFallback"
    )

    await user.click(screen.getByText("Research award"))
    expect(onAchievementClick).toHaveBeenCalledWith(second)
  })
})
