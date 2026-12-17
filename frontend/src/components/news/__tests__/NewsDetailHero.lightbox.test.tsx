import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"
import { NewsDetailHero } from "@/components/news/NewsDetailHero"

describe("NewsDetailHero lightbox", () => {
  it("describes the image lightbox with the article title when present", async () => {
    const user = userEvent.setup()

    render(
      <NewsDetailHero
        imageUrl="https://example.test/hero.jpg"
        displayTitle="Campus Research Center"
      />
    )

    await user.click(screen.getByRole("button", { name: "View full image" }))

    const dialog = screen.getByRole("dialog", { name: "View full image" })
    expect(dialog).toHaveAccessibleDescription("Campus Research Center")

    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("falls back to the generic cover description in the lightbox when the title is empty", async () => {
    const user = userEvent.setup()

    render(<NewsDetailHero imageUrl="https://example.test/hero.jpg" displayTitle="" />)

    await user.click(screen.getByRole("button", { name: "View full image" }))

    const dialog = screen.getByRole("dialog", { name: "View full image" })
    expect(dialog).toHaveAccessibleDescription("News cover image")
  })
})
