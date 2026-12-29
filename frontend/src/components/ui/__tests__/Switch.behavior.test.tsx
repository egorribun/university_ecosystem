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
    const [firstChild, focusRing, track, thumb] = Array.from(root.children) as HTMLElement[]

    expect(firstChild).toBe(input)
    expect(input).toHaveClass("peer")
    expect(JSON.parse(track?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      borderColor: "var(--border-control)",
      backgroundColor: "var(--bg-surface)",
    })
    expect(JSON.parse(thumb?.dataset.animate ?? "{}") as Record<string, unknown>).toMatchObject({
      x: 0,
      scale: 1,
    })
    expect(focusRing).toHaveClass("peer-focus-visible:shadow-focus")
    expect(focusRing?.className).not.toContain("opacity-dim")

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
    const [, , track, thumb] = Array.from(root.children) as HTMLElement[]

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

  it("uses a peer focus-visible ring and forwards focus callbacks without synthetic focus classes", () => {
    const onFocus = vi.fn()
    const onBlur = vi.fn()
    render(<Switch checked={false} aria-label="focusable" onFocus={onFocus} onBlur={onBlur} />)
    const input = screen.getByRole("switch", { name: "focusable" })
    const root = input.parentElement as HTMLElement
    const [firstChild, focusRing] = Array.from(root.children) as HTMLElement[]

    expect(firstChild).toBe(input)
    expect(input).toHaveClass("peer")
    expect(focusRing).toHaveClass("peer-focus-visible:shadow-focus")
    expect(focusRing?.className).not.toContain("opacity-dim")

    fireEvent.focus(input)
    expect(onFocus).toHaveBeenCalledOnce()
    expect(focusRing).not.toHaveClass("scale-100")
    expect(focusRing).not.toHaveClass("ring-4")

    fireEvent.blur(input)
    expect(onBlur).toHaveBeenCalledOnce()
    expect(focusRing).not.toHaveClass("scale-100")
    expect(focusRing).not.toHaveClass("ring-4")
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
    const [, focusRing, track, thumb] = Array.from(root.children) as HTMLElement[]

    expect(focusRing).not.toHaveClass("peer-focus-visible:shadow-focus")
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
      const [, , track, thumb] = Array.from(root.children) as HTMLElement[]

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
