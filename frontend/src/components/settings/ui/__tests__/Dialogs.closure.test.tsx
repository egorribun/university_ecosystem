import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/hooks/useFocusTrap", () => ({ default: () => ({ current: null }) }))

import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings/ui/Dialogs"

describe("settings Dialog closure paths", () => {
  it("falls back to the default width and renders optional labelled content", () => {
    const onClose = vi.fn()
    render(
      <Dialog open onClose={onClose} maxWidth="unsupported" ariaLabelledBy="dialog-title">
        <DialogTitle id="dialog-title">Title</DialogTitle>
        <DialogContent id="dialog-content">Body</DialogContent>
        <DialogActions>Actions</DialogActions>
      </Dialog>
    )

    const dialog = screen.getByRole("dialog", { name: "Title" })
    expect(dialog).toHaveClass("max-w-[40rem]")
    expect(dialog).toHaveAttribute("aria-labelledby", "dialog-title")
    expect(screen.getByText("Body")).toBeInTheDocument()

    const backdrop = screen.getByRole("presentation").firstElementChild
    expect(backdrop).not.toBeNull()
    fireEvent.click(backdrop!)
    expect(onClose).toHaveBeenCalledOnce()
  })

  // The stage-1 capture showed `maxWidth="xs" fullWidth` (the achievement and
  // QR dialogs) spanning 1393px: fullWidth dropped the cap. Every size keeps
  // its cap with or without fullWidth.
  it.each([
    ["xs", "max-w-[22rem]"],
    ["sm", "max-w-[30rem]"],
    ["md", "max-w-[40rem]"],
    ["lg", "max-w-[52rem]"],
    ["xl", "max-w-[64rem]"],
  ])("keeps the %s cap whether or not fullWidth is set", (maxWidth, cap) => {
    for (const fullWidth of [true, false]) {
      const view = render(
        <Dialog open onClose={vi.fn()} maxWidth={maxWidth} fullWidth={fullWidth}>
          <DialogContent>Body</DialogContent>
        </Dialog>
      )
      const dialog = screen.getByRole("dialog")
      expect(dialog).toHaveClass("w-full", cap, "max-h-[calc(100dvh-2rem)]", "overflow-y-auto")
      expect(dialog.className).not.toMatch(/max-w-none|overflow-hidden/u)
      view.unmount()
    }
  })

  it("centres the modal layer above the navbar, bottom nav and floating button", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogContent>Body</DialogContent>
      </Dialog>
    )
    expect(screen.getByRole("presentation")).toHaveClass(
      "fixed",
      "inset-0",
      "z-modal",
      "flex",
      "items-center",
      "justify-center"
    )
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
      render(
        <Dialog open onClose={vi.fn()}>
          <DialogContent>Reduced Body</DialogContent>
        </Dialog>
      )
      expect(screen.getByRole("dialog")).toBeInTheDocument()
      expect(screen.getByText("Reduced Body")).toBeInTheDocument()
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
})
