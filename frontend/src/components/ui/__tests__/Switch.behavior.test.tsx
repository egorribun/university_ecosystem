import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

// Keep the motion contract observable without starting a spring animation. The
// production component still uses Framer Motion; this focused suite verifies
// that its state machine receives the correct values for every interaction.
vi.mock("framer-motion", () => ({
  m: {
    span: ({ animate, initial, transition, ...props }: Record<string, unknown>) => (
      <span
        {...props}
        data-animate={JSON.stringify(animate)}
        data-initial={JSON.stringify(initial)}
        data-transition={JSON.stringify(transition)}
      />
    ),
  },
}))

import { Switch } from "@/components/ui/Switch"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"

describe("Switch behavior contract", () => {
  it("starts idle, enters hover only when enabled, and leaves hover on exit", () => {
    const { container } = render(<Switch checked={false} aria-label="notifications" />)
    const input = screen.getByRole("switch", { name: "notifications" })
    const root = input.parentElement as HTMLElement
    const [focusRing, track, thumb] = Array.from(root.children) as HTMLElement[]

    expect(JSON.parse(track?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      borderColor: "var(--border-control)",
      backgroundColor: "var(--bg-surface)",
    })
    expect(JSON.parse(thumb?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      x: 0,
      scale: 1,
    })
    expect(focusRing).toHaveClass("scale-90", "opacity-0")

    fireEvent.mouseEnter(root)
    expect(JSON.parse(track?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      borderColor: "var(--primary-hover)",
      backgroundColor: "var(--bg-surface-hover)",
    })
    expect(JSON.parse(thumb?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      scale: 1.1,
    })

    fireEvent.mouseLeave(root)
    expect(JSON.parse(track?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      borderColor: "var(--border-control)",
      backgroundColor: "var(--bg-surface)",
    })
    expect(container.firstElementChild).toBe(root)
  })

  it("keeps the checked track and thumb positions distinct", () => {
    const { container } = render(<Switch checked aria-label="enabled" className="custom-switch" />)
    const input = screen.getByRole("switch", { name: "enabled" })
    const root = input.parentElement as HTMLElement
    const [, track, thumb] = Array.from(root.children) as HTMLElement[]

    expect(root).toHaveClass("custom-switch")
    expect(JSON.parse(track?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      borderColor: "var(--primary-main)",
      backgroundColor: "var(--primary-main)",
    })
    expect(JSON.parse(thumb?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      x: 28,
      scale: 1,
    })
    expect(thumb).toHaveStyle({ transformOrigin: "left center" })
    expect(container.firstElementChild).toHaveClass("relative", "inline-flex", "min-h-11")
  })

  it("shows and restores the keyboard focus ring", () => {
    render(<Switch checked={false} aria-label="focusable" />)
    const input = screen.getByRole("switch", { name: "focusable" })
    const focusRing = input.parentElement?.firstElementChild
    expect(focusRing).toHaveClass("scale-90", "opacity-0")

    fireEvent.focus(input)
    expect(focusRing).toHaveClass("scale-100", "opacity-100", "ring-4")
    fireEvent.blur(input)
    expect(focusRing).toHaveClass("scale-90", "opacity-0")
  })

  it("does not throw when the optional change callback is omitted", () => {
    render(<Switch checked={false} aria-label="without callback" />)
    const input = screen.getByRole("switch", { name: "without callback" })
    expect(collectWindowErrors(() => fireEvent.click(input))).toEqual([])
  })

  it("does not enter hover state while disabled", () => {
    render(<Switch checked={false} disabled aria-label="disabled" />)
    const input = screen.getByRole("switch", { name: "disabled" })
    const root = input.parentElement as HTMLElement
    const [, track, thumb] = Array.from(root.children) as HTMLElement[]

    fireEvent.mouseEnter(root)
    expect(JSON.parse(track?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      borderColor: "var(--border-control)",
      backgroundColor: "var(--bg-surface)",
    })
    expect(JSON.parse(thumb?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      scale: 1,
    })
  })

  it("uses zero-duration transitions and skips initial thumb motion under reduced motion", () => {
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
      render(<Switch checked aria-label="reduced" />)
      const input = screen.getByRole("switch", { name: "reduced" })
      const root = input.parentElement as HTMLElement
      const [, track, thumb] = Array.from(root.children) as HTMLElement[]

      expect(root).toHaveClass("motion-reduce:hover:scale-100", "motion-reduce:active:scale-100")
      fireEvent.mouseEnter(root)
      expect(JSON.parse(thumb?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
        scale: 1,
      })
      expect(JSON.parse(track?.dataset.transition ?? "null")).toEqual({ duration: 0 })
      expect(JSON.parse(thumb?.dataset.initial ?? "null")).toBe(false)
      expect(JSON.parse(thumb?.dataset.transition ?? "null")).toEqual({ duration: 0 })
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
})
