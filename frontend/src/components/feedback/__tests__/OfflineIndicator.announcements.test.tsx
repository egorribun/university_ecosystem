import { Profiler } from "react"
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
    const commitSnapshots: Array<{ hasStatus: boolean; text: string }> = []

    render(
      <Profiler
        id="offline-indicator-live-region"
        onRender={() => {
          const region = document.body.querySelector('[role="status"]')
          commitSnapshots.push({
            hasStatus: region !== null,
            text: region?.textContent?.trim() ?? "",
          })
        }}
      >
        <OfflineIndicator />
      </Profiler>
    )

    const emptyRegionCommitIndex = commitSnapshots.findIndex(
      (snapshot) => snapshot.hasStatus && snapshot.text === ""
    )
    const announcedCommitIndex = commitSnapshots.findIndex(
      (snapshot) => snapshot.hasStatus && snapshot.text === "You're offline"
    )

    expect(emptyRegionCommitIndex).toBeGreaterThanOrEqual(0)
    expect(announcedCommitIndex).toBeGreaterThan(emptyRegionCommitIndex)
    expect(screen.getByRole("status")).toHaveTextContent("You're offline")
  })
})
