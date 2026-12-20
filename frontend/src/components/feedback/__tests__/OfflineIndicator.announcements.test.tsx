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

  it("mounts an empty status live region before publishing the initial offline announcement", () => {
    setOnline(false)
    const observer = new MutationObserver(() => undefined)
    observer.observe(document.body, { childList: true, subtree: true })
    let records: MutationRecord[]
    try {
      render(<OfflineIndicator />)
      records = observer.takeRecords()
    } finally {
      observer.disconnect()
    }

    const statusRegion = screen.getByRole("status")
    const regionInserted = records.findIndex(
      (record) => record.target === document.body && [...record.addedNodes].includes(statusRegion)
    )
    const announcementInserted = records.findIndex(
      (record) =>
        record.target === statusRegion &&
        [...record.addedNodes].some((node) => node.textContent?.includes("You're offline"))
    )

    expect(regionInserted).toBeGreaterThanOrEqual(0)
    expect(announcementInserted).toBeGreaterThan(regionInserted)
    expect(statusRegion).toHaveTextContent("You're offline")
  })
})
