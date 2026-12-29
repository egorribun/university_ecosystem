type _MockedModuleType1 = typeof import("focus-trap")
import { useState } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import useFocusTrap from "@/hooks/useFocusTrap"
import { ConfirmDialog } from "./ConfirmDialog"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { displayCheck: "none" },
      }),
  }
})

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

function Harness({
  loading = false,
  onCancel = () => {},
  onConfirm = () => {},
  onOutsideAction = () => {},
}: {
  loading?: boolean
  onCancel?: () => void
  onConfirm?: () => void
  onOutsideAction?: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>Open confirmation</button>
      <ConfirmDialog
        open={open}
        title="Delete item?"
        message="This cannot be undone."
        cancelText="Cancel"
        confirmText="Delete"
        isLoading={loading}
        onCancel={() => {
          onCancel()
          setOpen(false)
        }}
        onConfirm={onConfirm}
      />
      <button onClick={onOutsideAction}>Outside action</button>
    </>
  )
}

function LoadingOutcomeHarness({
  loading,
  openOverride,
  onCancel = () => {},
  onConfirm = () => {},
}: {
  loading?: boolean
  openOverride?: boolean
  onCancel?: () => void
  onConfirm?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [internalLoading, setInternalLoading] = useState(false)
  const isOpen = openOverride ?? open
  const isLoading = loading ?? internalLoading
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open confirmation
      </button>
      <ConfirmDialog
        open={isOpen}
        title="Delete item?"
        message="This cannot be undone."
        cancelText="Cancel"
        confirmText="Delete"
        isLoading={isLoading}
        onCancel={() => {
          onCancel()
          setOpen(false)
        }}
        onConfirm={() => {
          setInternalLoading(true)
          onConfirm()
        }}
      />
    </>
  )
}

describe("ConfirmDialog focus lifecycle", () => {
  it("focuses Cancel, contains keyboard traversal and returns focus after Escape", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(<Harness onCancel={onCancel} onConfirm={onConfirm} />)
    const opener = screen.getByRole("button", { name: "Open confirmation" })
    await user.click(opener)
    const cancel = screen.getByRole("button", { name: "Cancel" })
    const confirm = screen.getByRole("button", { name: "Delete" })
    await waitFor(() => expect(cancel).toHaveFocus())
    expectBaseUtility(confirm, "color", "var(--color-on-brand)")

    await user.tab({ shift: true })
    expect(confirm).toHaveFocus()
    await user.tab()
    expect(cancel).toHaveFocus()
    await user.keyboard("{Escape}")

    expect(onCancel).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("retains containment and blocks Escape while the confirmation is loading", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    const view = render(<Harness loading onCancel={onCancel} onConfirm={onConfirm} />)
    await user.click(screen.getByRole("button", { name: "Open confirmation" }))
    const dialog = screen.getByRole("alertdialog")
    await waitFor(() => expect(dialog).toHaveFocus())

    await user.tab()
    expect(dialog).toHaveFocus()
    await user.keyboard("{Escape}")
    expect(onCancel).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(dialog).toBeInTheDocument()

    view.rerender(<Harness onCancel={onCancel} onConfirm={onConfirm} />)
    await user.tab()
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus()
    await user.keyboard("{Escape}")
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it("keeps focus contained when Escape arrives from outside the dialog", async () => {
    const onCancel = vi.fn()
    render(
      <>
        <ConfirmDialog
          open
          title="Delete item?"
          message="This cannot be undone."
          cancelText="Cancel"
          confirmText="Delete"
          onCancel={onCancel}
          onConfirm={vi.fn()}
        />
        <button type="button">Outside action</button>
      </>
    )
    const cancel = screen.getByRole("button", { name: "Cancel" })
    await waitFor(() => expect(cancel).toHaveFocus())

    act(() => cancel.blur())
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      document.body.dispatchEvent(escape)
    })
    expect(escape.defaultPrevented).toBe(true)
    expect(onCancel).toHaveBeenCalledOnce()

    act(() => screen.getByRole("button", { name: "Outside action" }).focus())
    await waitFor(() =>
      expect(screen.getByRole("alertdialog").contains(document.activeElement)).toBe(true)
    )
  })

  it("blocks pointer activation of controls outside the open dialog", async () => {
    const user = userEvent.setup()
    const onOutsideAction = vi.fn()
    render(<Harness onOutsideAction={onOutsideAction} />)
    await user.click(screen.getByRole("button", { name: "Open confirmation" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())

    await user.click(screen.getByRole("button", { name: "Outside action" }))

    expect(onOutsideAction).not.toHaveBeenCalled()
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
  })

  it("returns focus to an enclosing trap without dismissing it", async () => {
    const user = userEvent.setup()
    const outerDeactivate = vi.fn()
    function OuterDialog() {
      const ref = useFocusTrap<HTMLDivElement>({
        active: true,
        onDeactivate: outerDeactivate,
      })
      return (
        <div ref={ref} role="dialog" aria-label="Outer dialog">
          <Harness />
        </div>
      )
    }
    render(<OuterDialog />)
    const opener = screen.getByRole("button", { name: "Open confirmation" })
    await waitFor(() => expect(opener).toHaveFocus())
    await user.click(opener)
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())
    await user.keyboard("{Escape}")
    await waitFor(() => expect(opener).toHaveFocus())
    expect(outerDeactivate).not.toHaveBeenCalled()
    await user.tab()
    expect(screen.getByRole("button", { name: "Outside action" })).toHaveFocus()
    await user.tab()
    expect(opener).toHaveFocus()
  })

  it("restores focus to the dialog and allows Escape after loading ends with the dialog open", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    const view = render(<LoadingOutcomeHarness onCancel={onCancel} onConfirm={onConfirm} />)
    await user.click(screen.getByRole("button", { name: "Open confirmation" }))
    const dialog = screen.getByRole("alertdialog")
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())

    const confirm = screen.getByRole("button", { name: "Delete" })
    await user.click(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())

    const activeElement = document.activeElement
    if (dialog.contains(activeElement) && activeElement instanceof HTMLElement) {
      act(() => activeElement.blur())
    }
    expect(dialog.contains(document.activeElement)).toBe(false)

    view.rerender(
      <LoadingOutcomeHarness loading={false} onCancel={onCancel} onConfirm={onConfirm} />
    )
    expect(dialog).toHaveFocus()

    await user.keyboard("{Escape}")
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onConfirm).toHaveBeenCalledOnce()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("returns focus to the opener when loading ends and the dialog closes together", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    const view = render(<LoadingOutcomeHarness onCancel={onCancel} onConfirm={onConfirm} />)
    const opener = screen.getByRole("button", { name: "Open confirmation" })
    await user.click(opener)
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())

    const confirm = screen.getByRole("button", { name: "Delete" })
    await user.click(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())

    view.rerender(
      <LoadingOutcomeHarness
        loading={false}
        openOverride={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    )
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("keeps focus inside the dialog when loading ends while the dialog still holds focus", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    const view = render(<LoadingOutcomeHarness onCancel={onCancel} onConfirm={onConfirm} />)
    await user.click(screen.getByRole("button", { name: "Open confirmation" }))
    const dialog = screen.getByRole("alertdialog")
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())

    const confirm = screen.getByRole("button", { name: "Delete" })
    await user.click(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())

    act(() => dialog.focus())
    expect(dialog).toHaveFocus()

    view.rerender(
      <LoadingOutcomeHarness loading={false} onCancel={onCancel} onConfirm={onConfirm} />
    )
    expect(dialog).toHaveFocus()
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it("moves focus to the dialog and swallows document Escape while loading", async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(<LoadingOutcomeHarness onCancel={onCancel} onConfirm={onConfirm} />)
    await user.click(screen.getByRole("button", { name: "Open confirmation" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())

    const confirm = screen.getByRole("button", { name: "Delete" })
    await user.click(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())

    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveFocus()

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
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveFocus()
  })

  it("keeps focus on the dialog without refocusing when loading starts while it is focused", async () => {
    const user = userEvent.setup()
    const view = render(<LoadingOutcomeHarness loading={false} />)
    await user.click(screen.getByRole("button", { name: "Open confirmation" }))
    const dialog = screen.getByRole("alertdialog")
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())

    act(() => dialog.focus())
    expect(dialog).toHaveFocus()
    const focusSpy = vi.spyOn(dialog, "focus")

    view.rerender(<LoadingOutcomeHarness loading />)
    expect(dialog).toHaveFocus()
    expect(focusSpy).not.toHaveBeenCalled()
    focusSpy.mockRestore()
  })

  it("does not pull focus to the dialog when reopening after closing while loading", async () => {
    const view = render(<LoadingOutcomeHarness loading openOverride />)
    const dialog = screen.getByRole("alertdialog")
    await waitFor(() => expect(dialog).toHaveFocus())

    view.rerender(<LoadingOutcomeHarness loading openOverride={false} />)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    const opener = screen.getByRole("button", { name: "Open confirmation" })
    act(() => opener.focus())
    expect(opener).toHaveFocus()

    view.rerender(<LoadingOutcomeHarness loading={false} openOverride />)
    const reopenedDialog = screen.getByRole("alertdialog")
    expect(reopenedDialog).not.toHaveFocus()

    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())
  })
})

it("keeps the Escape it handles away from the page behind the dialog", () => {
  const onCancel = vi.fn()
  const onOuterKey = vi.fn()
  document.addEventListener("keydown", onOuterKey)
  try {
    render(<Harness onCancel={onCancel} />)
    fireEvent.click(screen.getByRole("button", { name: "Open confirmation" }))
    const dialog = screen.getByRole("alertdialog")

    const notPrevented = fireEvent.keyDown(dialog, { key: "Escape" })

    expect(onCancel).toHaveBeenCalledOnce()
    expect(notPrevented).toBe(false)
    expect(onOuterKey).not.toHaveBeenCalled()
  } finally {
    document.removeEventListener("keydown", onOuterKey)
  }
})
