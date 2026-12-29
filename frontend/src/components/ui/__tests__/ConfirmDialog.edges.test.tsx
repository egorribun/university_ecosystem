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
  it("does not request preventScroll focus on initial open when not loading", () => {
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    render(<ConfirmDialog {...makeProps()} open isLoading={false} />)

    expect(focusSpy).not.toHaveBeenCalledWith({ preventScroll: true })
  })

  it("focuses the dialog without scrolling after loading cycles while focus is outside", () => {
    const props = makeProps()
    const { rerender } = render(<ConfirmDialog {...props} open isLoading={false} />)
    const dialog = screen.getByRole("alertdialog")
    act(() => {
      vi.advanceTimersByTime(0)
    })

    // In browsers, disabling the focused button drops focus back to <body>.
    rerender(<ConfirmDialog {...props} open isLoading />)
    blurActiveElement()
    expect(document.activeElement).toBe(document.body)

    const focusSpy = vi.spyOn(dialog, "focus")
    rerender(<ConfirmDialog {...props} open isLoading={false} />)

    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(dialog).toHaveFocus()
  })

  it("focuses the dialog without scrolling when opened loading and loading finishes", () => {
    const props = makeProps()
    const { rerender } = render(<ConfirmDialog {...props} open isLoading />)
    const dialog = screen.getByRole("alertdialog")
    act(() => {
      vi.advanceTimersByTime(0)
    })

    blurActiveElement()
    expect(document.activeElement).toBe(document.body)

    const focusSpy = vi.spyOn(dialog, "focus")
    rerender(<ConfirmDialog {...props} open isLoading={false} />)

    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(dialog).toHaveFocus()
  })

  it("resets loading tracking so reopening without loading does not refocus", () => {
    const props = makeProps()
    const { rerender } = render(<ConfirmDialog {...props} open isLoading />)
    const firstDialog = screen.getByRole("alertdialog")
    act(() => {
      vi.advanceTimersByTime(0)
    })
    blurActiveElement()

    const firstFocusSpy = vi.spyOn(firstDialog, "focus")
    rerender(<ConfirmDialog {...props} open isLoading={false} />)
    expect(firstFocusSpy).toHaveBeenCalledWith({ preventScroll: true })

    rerender(<ConfirmDialog {...props} open={false} isLoading={false} />)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    const reopenFocusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    rerender(<ConfirmDialog {...props} open isLoading={false} />)
    expect(reopenFocusSpy).not.toHaveBeenCalledWith({ preventScroll: true })
  })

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

  it("does not request preventScroll focus when opening while still loading", () => {
    const props = makeProps()
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    const { rerender } = render(<ConfirmDialog {...props} open={false} isLoading />)

    rerender(<ConfirmDialog {...props} open isLoading />)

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
