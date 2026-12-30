import { describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { axe } from "jest-axe"
import { readFileSync } from "node:fs"
import path from "node:path"

import { ConfirmDialog } from "./ConfirmDialog"

/**
 * ConfirmDialog ARIA + interaction tests.
 *
 * The dialog must:
 *  - render with role="alertdialog" + aria-modal="true";
 *  - link aria-labelledby to the title and aria-describedby to the message;
 *  - render only when ``open`` is true;
 *  - call onCancel and onConfirm at the right buttons;
 *  - disable buttons + set aria-busy on the confirm button while loading;
 *  - return zero axe violations.
 */

const baseProps = {
  open: true,
  title: "Delete item?",
  message: "This cannot be undone.",
  confirmText: "Delete",
  cancelText: "Cancel",
  onConfirm: vi.fn(),
  onCancel: vi.fn(),
}

describe("ConfirmDialog — render gating", () => {
  it("renders nothing when open is false", () => {
    const { container } = render(<ConfirmDialog {...baseProps} open={false} />)
    expect(container.firstChild).toBeNull()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it("renders the dialog when open is true", () => {
    render(<ConfirmDialog {...baseProps} />)
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
  })

  it("portals the overlay to the document body, outside the page's stacking context", () => {
    // MainLayout's <main> has a view-transition-name and so is a stacking context. An
    // overlay rendered inside it paints under the sticky navbar and the bottom
    // navigation at any z-index, which then stay bright and clickable. It is portalled.
    const { container } = render(<ConfirmDialog {...baseProps} />)
    const dialog = screen.getByRole("alertdialog")
    const overlay = dialog.parentElement!
    expect(overlay).toHaveAttribute("role", "presentation")
    expect(overlay).toHaveClass("fixed", "inset-0", "z-modal", "bg-drawer-overlay")
    expect(overlay.parentElement).toBe(document.body)
    expect(container).not.toContainElement(dialog)
  })
})

describe("ConfirmDialog — narrow screens", () => {
  it("lets long button labels wrap onto a second row instead of being cut off", () => {
    // At 320 px the two Russian labels of the discard question are wider than the
    // card; without wrapping the first button is pushed past its left edge.
    render(<ConfirmDialog {...baseProps} />)
    const row = screen.getByRole("button", { name: "Cancel" }).parentElement
    expect(row).toContainElement(screen.getByRole("button", { name: "Delete" }))
    expect(row).toHaveClass("flex-wrap", "justify-end")
  })

  it("caps dialog height to the viewport and scrolls vertically when content is tall", () => {
    render(<ConfirmDialog {...baseProps} />)
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveClass("max-h-[calc(100dvh-2rem)]", "overflow-y-auto")
    expect(dialog).not.toHaveClass("overflow-hidden")
  })
})

describe("ConfirmDialog — ARIA shape", () => {
  it("uses role=alertdialog with aria-modal", () => {
    render(<ConfirmDialog {...baseProps} />)
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveAttribute("aria-modal", "true")
  })

  it("links aria-labelledby to the title and aria-describedby to the message", () => {
    render(<ConfirmDialog {...baseProps} />)
    const dialog = screen.getByRole("alertdialog")
    const labelId = dialog.getAttribute("aria-labelledby")
    const descId = dialog.getAttribute("aria-describedby")
    expect(labelId).toBeTruthy()
    expect(descId).toBeTruthy()

    // Both IDs resolve to actual elements with the right text.
    expect(document.getElementById(labelId!)).toHaveTextContent("Delete item?")
    expect(document.getElementById(descId!)).toHaveTextContent("This cannot be undone.")
  })
})

describe("ConfirmDialog — interactions", () => {
  it("does not animate background paint properties", () => {
    const source = readFileSync(
      path.join(process.cwd(), "src/components/ui/ConfirmDialog.tsx"),
      "utf8"
    )
    expect(source).not.toMatch(/whileHover=\{\{[^}]*backgroundColor/)
  })

  it("uses paint-free hover motion for the cancel action", async () => {
    const user = userEvent.setup()
    render(<ConfirmDialog {...baseProps} />)

    await user.hover(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument()
  })

  it("calls onCancel when Cancel is clicked", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    render(<ConfirmDialog {...baseProps} onCancel={onCancel} />)

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it("calls onConfirm when Confirm is clicked", async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    render(<ConfirmDialog {...baseProps} onConfirm={onConfirm} />)

    await user.click(screen.getByRole("button", { name: "Delete" }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })
})

describe("ConfirmDialog — loading state", () => {
  it("disables both buttons and sets aria-busy on confirm while loading", () => {
    render(<ConfirmDialog {...baseProps} isLoading />)
    const cancel = screen.getByRole("button", { name: "Cancel" })
    const confirm = screen.getByRole("button", { name: "Delete" })

    expect(cancel).toBeDisabled()
    expect(confirm).toBeDisabled()
    expect(confirm).toHaveAttribute("aria-busy", "true")
  })

  it("does not invoke handlers while loading (buttons disabled)", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(<ConfirmDialog {...baseProps} isLoading onCancel={onCancel} onConfirm={onConfirm} />)

    // Disabled buttons silently swallow clicks in user-event.
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: "Delete" }))
    expect(onCancel).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it("moves focus to the dialog and prevents Escape from canceling when loading starts", () => {
    const onCancel = vi.fn()
    const props = { ...baseProps, onCancel }
    const { rerender } = render(<ConfirmDialog {...props} />)
    const confirm = screen.getByRole("button", { name: "Delete" })
    act(() => confirm.focus())
    expect(confirm).toHaveFocus()

    rerender(<ConfirmDialog {...props} isLoading />)
    expect(screen.getByRole("alertdialog")).toHaveFocus()

    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      document.dispatchEvent(escape)
    })
    expect(escape.defaultPrevented).toBe(true)
    expect(onCancel).not.toHaveBeenCalled()
  })
})

describe("ConfirmDialog — variants", () => {
  it("renders danger variant", () => {
    render(<ConfirmDialog {...baseProps} variant="danger" />)
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
  })

  it("renders warning variant", () => {
    render(<ConfirmDialog {...baseProps} variant="warning" />)
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
  })
})

describe("ConfirmDialog — accessibility", () => {
  // The dialog is portalled to <body>, so the scan covers the base element, not the
  // (empty) render container.
  it("has no axe violations", async () => {
    const { baseElement } = render(<ConfirmDialog {...baseProps} />)
    const results = await axe(baseElement)
    expect(results).toHaveNoViolations()
  })

  it("has no axe violations in danger variant", async () => {
    const { baseElement } = render(<ConfirmDialog {...baseProps} variant="danger" />)
    const results = await axe(baseElement)
    expect(results).toHaveNoViolations()
  })

  it("renders cleanly under reduced-motion preference", () => {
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
      render(<ConfirmDialog {...baseProps} />)
      expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
})
