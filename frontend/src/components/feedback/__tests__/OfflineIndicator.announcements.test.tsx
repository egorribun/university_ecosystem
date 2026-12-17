import { act, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const translations: Record<string, string> = {
  "offlineIndicator.offline": "You're offline",
  "offlineIndicator.online": "Back online",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => translations[key] ?? key,
    i18n: { language: "en" },
  }),
}))

import { OfflineIndicator } from "../OfflineIndicator"

function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    writable: true,
    value,
  })
}

describe("OfflineIndicator announcements", () => {
  afterEach(() => {
    setOnline(true)
    vi.restoreAllMocks()
  })

  it("suppresses the offline toast when a layout offline banner is mounted, but announces recovery", () => {
    setOnline(false)

    render(
      <>
        <div data-testid="offline-banner" />
        <OfflineIndicator />
      </>
    )

    const statusRegion = screen.getByRole("status")
    expect(statusRegion).toBeEmptyDOMElement()
    expect(screen.queryByText("You're offline")).not.toBeInTheDocument()

    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event("online"))
    })

    expect(statusRegion).toHaveTextContent("Back online")
  })
})
