import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () => {
  const { framerMotionMock } = await import("@/tests/helpers/framerMotionMock")
  return framerMotionMock()
})

import { ConfirmDialog } from "@/components/ui/ConfirmDialog"

const makeProps = () => ({
  title: "Delete item?",
  message: "This cannot be undone.",
  confirmText: "Delete",
  cancelText: "Cancel",
  onConfirm: vi.fn(),
  onCancel: vi.fn(),
})

function blurActiveElement() {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur()
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("ConfirmDialog loading focus restoration", () => {
  it.each([
    { label: "initial open when not loading", startClosedLoading: false, isLoading: false },
    { label: "opening while still loading", startClosedLoading: true, isLoading: true },
  ])("does not request preventScroll focus on $label", ({ startClosedLoading, isLoading }) => {
    const props = makeProps()
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    const { rerender } = render(
      <ConfirmDialog {...props} open={!startClosedLoading} isLoading={isLoading} />
    )
    if (startClosedLoading) rerender(<ConfirmDialog {...props} open isLoading={isLoading} />)

    expect(focusSpy).not.toHaveBeenCalledWith({ preventScroll: true })
  })

  it.each([
    { label: "after loading cycles", initialLoading: false },
    { label: "when opened loading", initialLoading: true },
  ])(
    "focuses the dialog without scrolling $label and loading finishes while focus is outside",
    ({ initialLoading }) => {
      const props = makeProps()
      const { rerender } = render(<ConfirmDialog {...props} open isLoading={initialLoading} />)
      const dialog = screen.getByRole("alertdialog")
      act(() => {
        vi.advanceTimersByTime(0)
      })

      // In browsers, disabling the focused button drops focus back to <body>.
      if (!initialLoading) rerender(<ConfirmDialog {...props} open isLoading />)
      blurActiveElement()
      expect(document.activeElement).toBe(document.body)

      const focusSpy = vi.spyOn(dialog, "focus")
      rerender(<ConfirmDialog {...props} open isLoading={false} />)

      expect(focusSpy).toHaveBeenCalledTimes(1)
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
      expect(dialog).toHaveFocus()
    }
  )

  it("does not throw or focus when loading finishes while closed", () => {
    const props = makeProps()
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    const { rerender } = render(<ConfirmDialog {...props} open={false} isLoading />)

    expect(() => {
      rerender(<ConfirmDialog {...props} open={false} isLoading={false} />)
    }).not.toThrow()
    expect(focusSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    rerender(<ConfirmDialog {...props} open isLoading={false} />)
    expect(focusSpy).not.toHaveBeenCalledWith({ preventScroll: true })
  })

  it("keeps focus unchanged when loading finishes with focus inside the dialog", () => {
    const props = makeProps()
    const { rerender } = render(<ConfirmDialog {...props} open isLoading />)
    const dialog = screen.getByRole("alertdialog")
    act(() => {
      vi.advanceTimersByTime(0)
    })
    expect(dialog).toHaveFocus()

    const focusSpy = vi.spyOn(dialog, "focus")
    rerender(<ConfirmDialog {...props} open isLoading={false} />)

    expect(focusSpy).not.toHaveBeenCalled()
    expect(dialog).toHaveFocus()
  })
})
