import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"

const navigate = vi.hoisted(() => vi.fn())

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
}))

import { NewsCardList } from "@/components/dashboard/NewsCardList"

describe("NewsCardList excerpt truncation", () => {
  it("trims trailing whitespace at the 110-character cut before appending the ellipsis", async () => {
    const contentWithSpaceAtCut = `${"a".repeat(109)} ${"b".repeat(10)}`
    const expectedExcerpt = `${"a".repeat(109)}…`
    const items: NewsItem[] = [
      {
        id: "news-space-at-cut",
        title: "Space at cut",
        content: contentWithSpaceAtCut,
        created_at: "2026-01-15T10:00:00.000Z",
      },
    ]

    render(<NewsCardList news={items} loading={false} locale="en" />)

    const excerpt = await screen.findByText(expectedExcerpt)
    expect(excerpt.textContent).toBe(expectedExcerpt)

    const row = screen.getByRole("button", { name: "Space at cut" })
    expect(row).toHaveAccessibleDescription(expect.stringContaining(expectedExcerpt))
    expect(row).not.toHaveAccessibleDescription(expect.stringContaining(`${"a".repeat(109)} …`))
  })
})
