import { act, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const translations: Record<string, string> = {
  "offlineIndicator.offline": "You're offline",
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => translations[key] ?? key,
    i18n: { language: "en" },
  }),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => undefined,
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => false,
}))

import Layout from "@/components/Layout"
import { OfflineIndicator, registerLayoutOfflineBanner } from "../OfflineIndicator"

function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    writable: true,
    value,
  })
}

function Harness({ showFirst, showSecond }: { showFirst: boolean; showSecond: boolean }) {
  return (
    <>
      <OfflineIndicator />
      {showFirst && (
        <Layout>
          <div />
        </Layout>
      )}
      {showSecond && (
        <Layout>
          <div />
        </Layout>
      )}
    </>
  )
}

describe("OfflineIndicator layout banner registration edges", () => {
  afterEach(() => {
    setOnline(true)
  })

  it("suppresses the offline toast when a layout mounts after OfflineIndicator and restores it on unmount", () => {
    setOnline(false)
    const { rerender } = render(<Harness showFirst={false} showSecond={false} />)

    expect(screen.getByTestId("offline-indicator-toast")).toHaveTextContent("You're offline")

    rerender(<Harness showFirst showSecond={false} />)

    expect(screen.getByTestId("offline-banner")).toHaveTextContent("You're offline")
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

    rerender(<Harness showFirst={false} showSecond={false} />)

    expect(screen.queryByTestId("offline-banner")).not.toBeInTheDocument()
    expect(screen.getByTestId("offline-indicator-toast")).toHaveTextContent("You're offline")
  })

  it("keeps the offline toast suppressed until the last mounted layout unmounts", () => {
    setOnline(false)
    const { rerender } = render(<Harness showFirst showSecond />)

    expect(screen.getAllByTestId("offline-banner")).toHaveLength(2)
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

    rerender(<Harness showFirst={false} showSecond />)

    expect(screen.getAllByTestId("offline-banner")).toHaveLength(1)
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

    rerender(<Harness showFirst={false} showSecond={false} />)

    expect(screen.queryByTestId("offline-banner")).not.toBeInTheDocument()
    expect(screen.getByTestId("offline-indicator-toast")).toHaveTextContent("You're offline")
  })

  it("ignores repeated cleanup calls for one banner registration while another remains", () => {
    setOnline(false)
    const unregisterFirst = registerLayoutOfflineBanner()
    const unregisterSecond = registerLayoutOfflineBanner()
    let releasedFirst = false
    let releasedSecond = false

    try {
      render(<OfflineIndicator />)
      expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

      releasedFirst = true
      act(() => {
        unregisterFirst()
      })
      expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

      act(() => {
        unregisterFirst()
      })
      expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

      releasedSecond = true
      act(() => {
        unregisterSecond()
      })
      expect(screen.getByTestId("offline-indicator-toast")).toHaveTextContent("You're offline")
    } finally {
      if (!releasedFirst || !releasedSecond) {
        act(() => {
          if (!releasedFirst) unregisterFirst()
          if (!releasedSecond) unregisterSecond()
        })
      }
    }
  })
})
