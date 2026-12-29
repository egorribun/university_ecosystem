import { act, render, screen } from "@testing-library/react"
import type { HTMLAttributes, ReactNode } from "react"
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

vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
  m: {
    div: function MotionDiv({
      children,
      initial: _initial,
      animate: _animate,
      exit: _exit,
      transition: _transition,
      variants: _variants,
      ...props
    }: HTMLAttributes<HTMLDivElement> & {
      children?: ReactNode
      initial?: unknown
      animate?: unknown
      exit?: unknown
      transition?: unknown
      variants?: unknown
    }) {
      return <div {...props}>{children}</div>
    },
  },
}))

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => undefined,
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => false,
}))

import Layout from "@/components/Layout"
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
        <Layout>
          <div />
        </Layout>
        <OfflineIndicator />
      </>
    )

    const statusRegion = screen
      .getAllByRole("status")
      .find((node) => !node.hasAttribute("data-testid"))
    expect(statusRegion).toBeDefined()
    expect(statusRegion).toBeEmptyDOMElement()
    expect(screen.getByTestId("offline-banner")).toHaveTextContent("You're offline")
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event("online"))
    })

    expect(statusRegion).toHaveTextContent("Back online")
  })

  it("shows only one offline status region when transitioning offline alongside Layout and still announces recovery", () => {
    setOnline(true)
    render(
      <>
        <Layout>
          <div />
        </Layout>
        <OfflineIndicator />
      </>
    )

    setOnline(false)
    act(() => {
      window.dispatchEvent(new Event("offline"))
    })

    const offlineStatuses = screen
      .getAllByRole("status")
      .filter((node) => node.textContent?.includes("You're offline"))
    expect(offlineStatuses).toHaveLength(1)
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event("online"))
    })

    const onlineStatuses = screen
      .getAllByRole("status")
      .filter((node) => node.textContent?.includes("Back online"))
    expect(onlineStatuses).toHaveLength(1)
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
