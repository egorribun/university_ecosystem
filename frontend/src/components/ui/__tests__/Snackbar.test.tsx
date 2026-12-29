import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"

import Snackbar from "@/components/ui/Snackbar"

// Pure component (no providers); fake timers exercise the auto-close branch.

const liveRegions = (container: HTMLElement) =>
  container.querySelectorAll("[aria-live], [role='status'], [role='alert']")

const politeRegion = (container: HTMLElement) => {
  const regions = liveRegions(container)
  expect(regions).toHaveLength(1)
  const region = regions[0] as HTMLElement
  expect(region).toHaveAttribute("aria-live", "polite")
  expect(region).toHaveAttribute("aria-atomic", "true")
  expect(region).toHaveClass("sr-only")
  return region
}

describe("Snackbar", () => {
  afterEach(() => vi.useRealTimers())

  it("renders the message in a toast that is not itself a live region", () => {
    render(<Snackbar open message="Saved!" onClose={() => {}} />)
    const toast = screen.getByText("Saved!", { ignore: ".sr-only" })
    expect(toast).toHaveClass("bg-surface", "shadow-md")
    expect(toast.closest("[aria-live], [role]")).toBeNull()
  })

  it("portals the visible toast to document.body across the viewport width while keeping the live region inline", () => {
    const { container } = render(
      <div data-testid="low-z-ancestor" className="relative z-[1]">
        <Snackbar open message="Network error" onClose={() => {}} />
      </div>
    )
    const lowZAncestor = screen.getByTestId("low-z-ancestor")
    const region = politeRegion(container)
    const toastCard = screen.getByText("Network error", { ignore: ".sr-only" })
    const toastContainer = toastCard.parentElement as HTMLElement

    expect(lowZAncestor).toContainElement(region)
    expect(lowZAncestor).not.toContainElement(toastContainer)
    expect(document.body).toContainElement(toastContainer)
    expect(toastContainer).toHaveClass("inset-x-4", "flex", "justify-center")
    expect(toastContainer).not.toHaveClass("left-1/2")
    expect(toastContainer).not.toHaveClass("-translate-x-1/2")
    expect(toastCard).toHaveClass("max-w-md")
  })

  it("clears the mobile bottom navigation and safe area", () => {
    render(<Snackbar open message="Saved!" onClose={() => {}} />)
    const toastContainer = screen.getByText("Saved!", { ignore: ".sr-only" })
      .parentElement as HTMLElement
    expect(toastContainer).toHaveClass(
      "bottom-[calc(var(--bottom-nav-h)+var(--safe-area-bottom)+1rem)]",
      "md:bottom-6"
    )
    expect(toastContainer).not.toHaveClass("bottom-24")
  })

  it("renders only its empty live region when closed", () => {
    const { container } = render(<Snackbar open={false} message="Hidden" onClose={() => {}} />)
    expect(container.childElementCount).toBe(1)
    expect(politeRegion(container).textContent).toBe("")
    expect(screen.queryByText("Hidden")).not.toBeInTheDocument()
  })

  it("renders only its empty live region when the message is empty", () => {
    const { container } = render(<Snackbar open message="" onClose={() => {}} />)
    expect(container.childElementCount).toBe(1)
    expect(politeRegion(container).textContent).toBe("")
  })

  it("auto-closes after the duration elapses", () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    render(<Snackbar open message="Bye" onClose={onClose} duration={1000} />)
    expect(onClose).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("does not schedule an auto-close while closed or without a message", () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const { rerender } = render(<Snackbar open={false} message="Hidden" onClose={onClose} />)
    vi.advanceTimersByTime(5000)
    rerender(<Snackbar open message="" onClose={onClose} />)
    vi.advanceTimersByTime(5000)

    expect(onClose).not.toHaveBeenCalled()
  })

  it("restarts the auto-close window when a new message replaces the old one", () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const { rerender } = render(<Snackbar open message="First" onClose={onClose} duration={1000} />)
    vi.advanceTimersByTime(600)
    rerender(<Snackbar open message="Second" onClose={onClose} duration={1000} />)
    vi.advanceTimersByTime(600)

    expect(onClose).not.toHaveBeenCalled()
    vi.advanceTimersByTime(400)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("cancels the pending auto-close when dismissed early", () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const { rerender } = render(<Snackbar open message="Bye" onClose={onClose} duration={1000} />)
    rerender(<Snackbar open={false} message="Bye" onClose={onClose} duration={1000} />)
    vi.advanceTimersByTime(2000)

    expect(onClose).not.toHaveBeenCalled()
  })
})

describe("Snackbar announcements", () => {
  it("writes the message into the polite region that was mounted before it", () => {
    const { container, rerender } = render(
      <Snackbar open={false} message="Saved" onClose={() => {}} />
    )
    const region = politeRegion(container)
    expect(region.textContent).toBe("")

    rerender(<Snackbar open message="Saved" onClose={() => {}} />)

    // The same element now holds the text, and it is the only live region:
    // the message is announced once, politely, while the toast shows it.
    expect(politeRegion(container)).toBe(region)
    expect(region.textContent).toBe("Saved")
    expect(screen.getByText("Saved", { ignore: ".sr-only" })).toBeVisible()
  })

  it("announces each new message and not a re-render of the shown one", () => {
    const { container, rerender } = render(<Snackbar open message="First" onClose={() => {}} />)
    const region = politeRegion(container)
    expect(region.textContent).toBe("First")

    // A caller's fresh onClose restarts the timer but is not a new message.
    rerender(<Snackbar open message="First" onClose={() => {}} />)
    expect(region.textContent).toBe("First")

    rerender(<Snackbar open message="Second" onClose={() => {}} />)
    expect(region.textContent).toBe("Second")
  })

  it("empties the region on close, so the same message shown again is announced again", () => {
    const { container, rerender } = render(
      <Snackbar open message="Retry failed" onClose={() => {}} />
    )
    const region = politeRegion(container)
    expect(region.textContent).toBe("Retry failed")

    rerender(<Snackbar open={false} message="Retry failed" onClose={() => {}} />)
    expect(region.textContent).toBe("")

    rerender(<Snackbar open message="Retry failed" onClose={() => {}} />)
    expect(politeRegion(container)).toBe(region)
    expect(region.textContent).toBe("Retry failed")
  })
})
