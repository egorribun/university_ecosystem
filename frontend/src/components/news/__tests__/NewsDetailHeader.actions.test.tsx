import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { NewsDetailHeader } from "@/components/news/NewsDetailHeader"

const baseProps = {
  displayTitle: "Campus Research Center Opening",
  createdAt: "2026-05-20T09:00:00Z",
  createdAtIso: "2026-05-20T09:00:00.000Z",
  createdAtLabel: "20 May 2026",
  readingTimeMinutes: 4,
  isLiked: false,
  likesCount: 12,
  bookmarked: false,
  isAdmin: false,
  saving: false,
  deleting: false,
  sharing: false,
  onShare: vi.fn(),
  onToggleLike: vi.fn(),
  onToggleBookmark: vi.fn(),
  onEditOpen: vi.fn(),
  onDeleteOpen: vi.fn(),
}

describe("NewsDetailHeader actions", () => {
  it("sets an explicit bookmark aria-label when the article is not saved", async () => {
    const user = userEvent.setup()
    const onToggleBookmark = vi.fn()
    const { rerender } = render(
      <NewsDetailHeader {...baseProps} bookmarked={false} onToggleBookmark={onToggleBookmark} />
    )

    const saveButton = screen.getByRole("button", { name: "Save" })
    expect(saveButton).toHaveAttribute("aria-label", "Save")

    await user.click(saveButton)
    expect(onToggleBookmark).toHaveBeenCalledOnce()

    rerender(
      <NewsDetailHeader {...baseProps} bookmarked={true} onToggleBookmark={onToggleBookmark} />
    )

    const removeBookmarkButton = screen.getByRole("button", { name: "Remove bookmark" })
    expect(removeBookmarkButton).toHaveAttribute("aria-label", "Remove bookmark")
    expect(removeBookmarkButton).toHaveTextContent("Saved")
  })
})
