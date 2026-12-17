import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import compiledCss from "@/styles/tailwind.css?inline"

const motionCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>)

vi.mock("framer-motion", async () => {
  const base = (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
  const baseDiv = base.m.div!
  return {
    ...base,
    m: {
      ...base.m,
      div: (props: Parameters<typeof baseDiv>[0]) => {
        motionCalls.push(props)
        return baseDiv(props)
      },
    },
  }
})

import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings/ui/Dialogs"

function stubReducedMotion(reduced: boolean) {
  const original = window.matchMedia
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: reduced && query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }),
  })
  return () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: original,
    })
  }
}

afterEach(() => {
  motionCalls.length = 0
  document.body.style.overflow = ""
  vi.restoreAllMocks()
})

describe("Settings Dialogs", () => {
  it("renders accessible dialog subcomponents, applies width caps from compiled CSS, and closes on backdrop click", () => {
    const style = document.createElement("style")
    style.textContent = compiledCss
    document.head.append(style)
    const onClose = vi.fn()

    try {
      const { rerender } = render(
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
      expect(getComputedStyle(dialog).maxWidth).toBe("640px")

      const backdrop = screen.getByRole("presentation").firstElementChild
      expect(backdrop).not.toBeNull()
      fireEvent.click(backdrop!)
      expect(onClose).toHaveBeenCalledOnce()

      rerender(
        <Dialog open onClose={onClose} maxWidth="xs">
          <DialogTitle>Compact</DialogTitle>
          <DialogContent>Short detail</DialogContent>
        </Dialog>
      )
      expect(getComputedStyle(screen.getByRole("dialog")).maxWidth).toBe("352px")
    } finally {
      style.remove()
    }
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

  it("configures backdrop and dialog motion props using the exact prefers-reduced-motion query", () => {
    const onClose = vi.fn()
    const restoreStandard = stubReducedMotion(false)
    try {
      const { unmount } = render(
        <Dialog open onClose={onClose}>
          <DialogTitle>Standard motion</DialogTitle>
        </Dialog>
      )

      const dialogProps = motionCalls.filter((props) => props.role === "dialog").at(-1)
      const backdropProps = motionCalls.filter((props) => props.role !== "dialog").at(-1)
      expect(backdropProps).toMatchObject({
        initial: { opacity: 0 },
        animate: { opacity: 1 },
        exit: { opacity: 0 },
        transition: undefined,
      })
      expect(dialogProps).toMatchObject({
        initial: { opacity: 0, scale: 0.95, y: 10 },
        animate: { opacity: 1, scale: 1, y: 0 },
        exit: { opacity: 0, scale: 0.95, y: 10 },
        transition: undefined,
      })
      unmount()
    } finally {
      restoreStandard()
    }

    motionCalls.length = 0
    const restoreReduced = stubReducedMotion(true)
    try {
      render(
        <Dialog open onClose={onClose}>
          <DialogTitle>Reduced motion</DialogTitle>
        </Dialog>
      )

      const dialogProps = motionCalls.filter((props) => props.role === "dialog").at(-1)
      const backdropProps = motionCalls.filter((props) => props.role !== "dialog").at(-1)
      expect(backdropProps).toMatchObject({
        initial: false,
        animate: { opacity: 1 },
        exit: undefined,
        transition: { duration: 0 },
      })
      expect(dialogProps).toMatchObject({
        initial: false,
        animate: { opacity: 1, scale: 1, y: 0 },
        exit: undefined,
        transition: { duration: 0 },
      })
    } finally {
      restoreReduced()
    }
  })
})
