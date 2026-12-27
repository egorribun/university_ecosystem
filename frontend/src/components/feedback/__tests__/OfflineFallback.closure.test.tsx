import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const navigate = vi.hoisted(() => vi.fn())

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { NoConnection, OfflineFallback } from "@/components/feedback/OfflineFallback"

describe("OfflineFallback closure paths", () => {
  let originalLocation: Location

  beforeEach(() => {
    originalLocation = window.location
    const location = Object.create(originalLocation) as Location
    Object.defineProperty(location, "reload", { value: vi.fn(), configurable: true })
    Object.defineProperty(window, "location", { value: location, configurable: true })
    navigate.mockReset()
  })

  afterEach(() => {
    Object.defineProperty(window, "location", {
      value: originalLocation,
      configurable: true,
    })
  })

  it("reloads by default and can navigate back home", () => {
    render(<OfflineFallback />)

    fireEvent.click(screen.getByRole("button", { name: "offlineFallback.retry" }))
    expect(window.location.reload).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole("button", { name: "offlineFallback.backHome" }))
    expect(navigate).toHaveBeenCalledWith({ to: "/" })
  })

  it.each([
    ["the full fallback", OfflineFallback],
    ["the compact notice", NoConnection],
  ])("retries from %s by itself once back online, only while shown", (_name, Fallback) => {
    const onRetry = vi.fn()
    const { unmount } = render(<Fallback onRetry={onRetry} />)

    fireEvent(window, new Event("online"))
    expect(onRetry).toHaveBeenCalledTimes(1)
    // The handler takes no argument: a query's refetch would read the event as options.
    expect(onRetry).toHaveBeenLastCalledWith()

    unmount()
    fireEvent(window, new Event("online"))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("offers no retry and listens for nothing without a handler", () => {
    const listen = vi.spyOn(window, "addEventListener")

    render(<NoConnection />)

    expect(screen.getByText("common:statuses.noConnection")).toBeInTheDocument()
    // Several of these stand on one page; the app's offline banner announces.
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(listen).not.toHaveBeenCalledWith("online", expect.anything())
    listen.mockRestore()
  })

  it("renders cleanly when reduced motion is preferred", () => {
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }))
    try {
      render(<OfflineFallback />)
      expect(screen.getByRole("heading", { name: "offlineFallback.title" })).toBeInTheDocument()
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
})
