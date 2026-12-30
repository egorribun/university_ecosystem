import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { EventDetailHero } from "@/components/events/EventDetailHero"
import { IMAGE_PLACEHOLDER_URL } from "@/constants/placeholders"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const baseProps = { imageUrl: "https://picsum.photos/seed/event-detail/1200/675" }

describe("EventDetailHero", () => {
  it("renders the hero image and a zoom button", () => {
    render(<EventDetailHero {...baseProps} />)
    const zoom = screen.getByRole("button", { name: "events:detail.actions.zoom" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    // The button is a flat surface chip, so the icon uses the primary text token.
    expectBaseUtility(zoom, "width", "calc(var(--spacing) * 11)")
    expectBaseUtility(zoom, "color", "var(--color-text-primary)")
  })

  it("opens and closes the lightbox", async () => {
    const user = userEvent.setup()
    render(<EventDetailHero {...baseProps} />)
    await user.click(screen.getByRole("button", { name: "events:detail.actions.zoom" }))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    const close = screen.getByRole("button", { name: "common:buttons.close" })
    expectBaseUtility(close, "width", "calc(var(--spacing) * 11)")
    expectBaseUtility(close, "height", "calc(var(--spacing) * 11)")
    await user.click(close)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("renders the lightbox image through the media proxy with fallback on error", async () => {
    const user = userEvent.setup()
    render(<EventDetailHero imageUrl="/media/events/poster.png" />)
    await user.click(screen.getByRole("button", { name: "events:detail.actions.zoom" }))

    const dialog = screen.getByRole("dialog")
    const img = within(dialog).getByRole("img")
    if (!(img instanceof HTMLImageElement)) throw new Error("Expected lightbox image")
    expect(img.getAttribute("src")).toBeTruthy()
    expect(new URL(img.src).pathname).toBe("/api/v1/img/media/events/poster.png")
    expect(img.style.objectFit).toBe("contain")
    expect(img).not.toHaveAttribute("srcset")
    expect(img).not.toHaveAttribute("sizes")
    expect(new URL(img.src).searchParams.has("w")).toBe(false)
    expect(img).toHaveAttribute("loading", "eager")
    expect(img).toHaveAttribute("draggable", "false")

    fireEvent.error(img)
    expect(new URL(img.src).pathname).toBe(IMAGE_PLACEHOLDER_URL)
  })
})
