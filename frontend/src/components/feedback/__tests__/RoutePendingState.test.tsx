import { act, render, screen } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it } from "vitest"
import i18n from "@/i18n/config"
import { RoutePendingState } from "@/components/feedback/RoutePendingState"

describe("RoutePendingState", () => {
  afterEach(async () => {
    await act(async () => {
      await i18n.changeLanguage("en")
    })
  })

  it("announces the localized page wait as a polite status", () => {
    render(<RoutePendingState />)

    const status = screen.getByRole("status")
    expect(status).toHaveAttribute("aria-live", "polite")
    expect(status).toHaveTextContent("Loading the page…")
    expect(status).toHaveClass("bg-page", "text-text-secondary", "min-h-dvh")
  })

  it("follows the active language", async () => {
    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    render(<RoutePendingState />)

    expect(screen.getByRole("status")).toHaveTextContent("Загружаем страницу…")
  })

  it("keeps the decorative brand spinner silent and still under reduced motion", () => {
    render(<RoutePendingState />)

    const spinner = screen.getByRole("status").querySelector('[aria-hidden="true"]')
    expect(spinner).toHaveClass("text-brand", "animate-spin", "motion-reduce:animate-none")
  })

  it("renders the same markup on the server as on the client", () => {
    const serverMarkup = renderToString(<RoutePendingState />)
    const { container } = render(<RoutePendingState />)

    expect(container.innerHTML).toBe(serverMarkup)
  })
})
