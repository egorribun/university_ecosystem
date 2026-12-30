import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings/ui/Dialogs"

afterEach(() => {
  document.body.style.overflow = ""
  vi.restoreAllMocks()
})

describe("Settings Dialogs", () => {
  it("renders accessible dialog subcomponents and closes on backdrop click", () => {
    const onClose = vi.fn()

    render(
      <Dialog
        open
        onClose={onClose}
        ariaLabelledBy="settings-dialog-title"
        ariaDescribedBy="settings-dialog-content"
      >
        <DialogTitle id="settings-dialog-title">Account preferences</DialogTitle>
        <DialogContent id="settings-dialog-content">Update notification delivery.</DialogContent>
        <DialogActions>
          <button type="button" onClick={onClose}>
            Done
          </button>
        </DialogActions>
      </Dialog>
    )

    const dialog = screen.getByRole("dialog", { name: "Account preferences" })
    expect(dialog).toHaveAttribute("aria-modal", "true")
    expect(dialog).toHaveAccessibleDescription("Update notification delivery.")

    const backdrop = screen.getByRole("presentation").firstElementChild
    expect(backdrop).not.toBeNull()
    fireEvent.click(backdrop!)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("locks body scroll only while open and restores previous overflow on close and unmount", () => {
    const onClose = vi.fn()
    document.body.style.overflow = "scroll"

    const { rerender } = render(
      <Dialog open={false} onClose={onClose}>
        <DialogContent>Hidden content</DialogContent>
      </Dialog>
    )
    expect(document.body.style.overflow).toBe("scroll")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    rerender(
      <Dialog open onClose={onClose}>
        <DialogContent>Visible content</DialogContent>
      </Dialog>
    )
    expect(document.body.style.overflow).toBe("hidden")

    rerender(
      <Dialog open={false} onClose={onClose}>
        <DialogContent>Hidden again</DialogContent>
      </Dialog>
    )
    expect(document.body.style.overflow).toBe("scroll")

    document.body.style.overflow = "auto"
    const { unmount } = render(
      <Dialog open onClose={onClose}>
        <DialogContent>Unmount test</DialogContent>
      </Dialog>
    )
    expect(document.body.style.overflow).toBe("hidden")
    unmount()
    expect(document.body.style.overflow).toBe("auto")
  })

  it("activates the focus trap while open and deactivates it when open transitions from true to false", () => {
    const onCloseWhileOpen = vi.fn()
    const { unmount } = render(
      <Dialog open onClose={onCloseWhileOpen}>
        <DialogTitle>Security</DialogTitle>
        <DialogActions>
          <button type="button">Confirm</button>
        </DialogActions>
      </Dialog>
    )

    fireEvent.keyDown(document, { key: "Escape" })
    expect(onCloseWhileOpen).toHaveBeenCalledOnce()
    // By default, Escape releases the trap so a second Escape does not fire onClose again.
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onCloseWhileOpen).toHaveBeenCalledOnce()
    unmount()

    const onCloseAfterToggle = vi.fn()
    const { rerender } = render(
      <Dialog open onClose={onCloseAfterToggle}>
        <DialogTitle>Security</DialogTitle>
        <DialogActions>
          <button type="button">Confirm</button>
        </DialogActions>
      </Dialog>
    )

    rerender(
      <Dialog open={false} onClose={onCloseAfterToggle}>
        <DialogTitle>Security</DialogTitle>
        <DialogActions>
          <button type="button">Confirm</button>
        </DialogActions>
      </Dialog>
    )

    fireEvent.keyDown(document, { key: "Escape" })
    expect(onCloseAfterToggle).not.toHaveBeenCalled()
  })
})
