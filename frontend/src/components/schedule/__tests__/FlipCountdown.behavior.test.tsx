import { act, render, screen, within } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { FlipCountdown, getSecondsUntilTarget } from "@/components/schedule/FlipCountdown"

describe("FlipCountdown behavior", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("accounts for non-zero seconds in the campus timezone", () => {
    // 2026-10-18T21:30:17Z is 03:15:17 in Asia/Kathmandu (UTC+05:45);
    // target 210 min (03:30:00) leaves 14 minutes 43 seconds (883s).
    const instant = new Date("2026-10-18T21:30:17Z")
    vi.setSystemTime(instant)

    expect(getSecondsUntilTarget(210, instant, "Asia/Kathmandu")).toBe(883)

    render(
      <CampusTimezoneProvider timeZone="Asia/Kathmandu">
        <FlipCountdown targetMinutes={210} />
      </CampusTimezoneProvider>
    )

    expect(screen.getByRole("timer")).toHaveAttribute(
      "aria-label",
      "14 minutes 43 seconds remaining"
    )
  })

  it("updates the outgoing flip flap digit across consecutive ticks", () => {
    vi.setSystemTime(new Date(2026, 5, 16, 9, 59, 55))
    render(<FlipCountdown targetMinutes={600} />)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    const fourSeconds = screen.getByLabelText("4 seconds")
    expect(within(fourSeconds).getByText("5")).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    const threeSeconds = screen.getByLabelText("3 seconds")
    expect(within(threeSeconds).getByText("4")).toBeInTheDocument()
    expect(within(threeSeconds).queryByText("5")).not.toBeInTheDocument()
  })

  it("keeps ticking across multiple seconds and invokes onComplete only at zero", () => {
    const onComplete = vi.fn()
    vi.setSystemTime(new Date(2026, 5, 16, 9, 59, 57))
    render(<FlipCountdown targetMinutes={600} onComplete={onComplete} />)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByRole("timer")).toHaveAttribute("aria-label", "0 minutes 2 seconds remaining")
    expect(onComplete).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByRole("timer")).toHaveAttribute("aria-label", "0 minutes 1 seconds remaining")
    expect(onComplete).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByRole("timer")).toHaveAttribute("aria-label", "0 minutes 0 seconds remaining")
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it("renders dash placeholders for both minute and second digit groups during SSR", () => {
    vi.setSystemTime(new Date(2026, 5, 16, 9, 59, 55))
    const html = renderToString(<FlipCountdown targetMinutes={600} />)
    const parsed = new DOMParser().parseFromString(html, "text/html")
    const host = document.createElement("div")
    for (const child of Array.from(parsed.body.childNodes)) {
      host.appendChild(document.importNode(child, true))
    }
    document.body.appendChild(host)

    try {
      const root = within(host)
      expect(root.getByRole("timer")).not.toHaveAttribute("data-urgent")
      expect(root.getByLabelText("- tens of minutes")).toBeInTheDocument()
      expect(root.getByLabelText("- minutes")).toBeInTheDocument()
      expect(root.getByLabelText("- tens of seconds")).toBeInTheDocument()
      expect(root.getByLabelText("- seconds")).toBeInTheDocument()
    } finally {
      host.remove()
    }
  })
})
