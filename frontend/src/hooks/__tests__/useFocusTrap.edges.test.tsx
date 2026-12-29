import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

type FocusTrapModule = typeof import("focus-trap")

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<FocusTrapModule>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      }),
  }
})

import useFocusTrap from "@/hooks/useFocusTrap"

function TrappedDialog({ onClose }: { onClose: () => void }) {
  const ref = useFocusTrap<HTMLDivElement>({ active: true, onDeactivate: onClose })
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Edit">
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  )
}

function LostOpenerPage({ withMain }: { withMain: boolean }) {
  const [open, setOpen] = useState(false)
  const [used, setUsed] = useState(false)
  const content = (
    <>
      <button
        type="button"
        disabled={used}
        onClick={() => {
          setOpen(true)
          setUsed(true)
        }}
      >
        Open
      </button>
      {open ? <TrappedDialog onClose={() => setOpen(false)} /> : null}
    </>
  )
  return withMain ? (
    <main id="main-content" tabIndex={-1}>
      {content}
    </main>
  ) : (
    <div>{content}</div>
  )
}

function ToggleEscapeTrap({
  onEscape,
  onDeactivate,
}: {
  onEscape?: (() => void) | undefined
  onDeactivate: () => void
}) {
  const ref = useFocusTrap<HTMLDivElement>({ active: true, onEscape, onDeactivate })
  return (
    <div ref={ref}>
      <button type="button">inside</button>
    </div>
  )
}

describe("useFocusTrap edge cases", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("focuses #main-content without scrolling or refocusing a disabled opener", async () => {
    const user = userEvent.setup()
    render(<LostOpenerPage withMain />)

    const opener = screen.getByRole("button", { name: "Open" })
    const main = screen.getByRole("main")
    await user.click(opener)

    const close = screen.getByRole("button", { name: "Close" })
    await waitFor(() => expect(close).toHaveFocus())

    const mainFocus = vi.spyOn(main, "focus")
    const openerFocus = vi.spyOn(opener, "focus")

    await user.click(close)
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(main).toHaveFocus())

    expect(mainFocus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true })
    expect(openerFocus).not.toHaveBeenCalled()
  })

  it("closes safely when the opener is disabled and #main-content is absent", () => {
    vi.useFakeTimers()
    try {
      render(<LostOpenerPage withMain={false} />)
      const opener = screen.getByRole("button", { name: "Open" })
      opener.focus()
      fireEvent.click(opener)
      act(() => {
        vi.runOnlyPendingTimers()
      })
      const close = screen.getByRole("button", { name: "Close" })
      expect(close).toHaveFocus()
      expect(opener).toBeDisabled()

      fireEvent.click(close)
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(() => {
        act(() => {
          vi.runOnlyPendingTimers()
        })
      }).not.toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the trap active after a prevented Escape when onEscape is set", async () => {
    const user = userEvent.setup()
    const onEscape = vi.fn()
    const onDeactivate = vi.fn()

    function PreventedEscapeTrap() {
      const ref = useFocusTrap<HTMLDivElement>({ active: true, onEscape, onDeactivate })
      return (
        <>
          <div ref={ref}>
            <button
              type="button"
              onKeyDown={(event) => {
                if (event.key === "Escape") event.preventDefault()
              }}
            >
              inner
            </button>
            <button type="button">second</button>
          </div>
          <button type="button">outside</button>
        </>
      )
    }

    render(<PreventedEscapeTrap />)
    const inner = screen.getByRole("button", { name: "inner" })
    const second = screen.getByRole("button", { name: "second" })
    await waitFor(() => expect(inner).toHaveFocus())

    await user.keyboard("{Escape}")

    expect(onEscape).not.toHaveBeenCalled()
    expect(onDeactivate).not.toHaveBeenCalled()
    await user.tab()
    expect(second).toHaveFocus()
    await user.tab()
    expect(inner).toHaveFocus()
  })

  it("reconfigures Escape handling when onEscape is added or removed while active", async () => {
    const user = userEvent.setup()
    const onEscape = vi.fn()
    const onDeactivate = vi.fn()

    const { rerender } = render(
      <ToggleEscapeTrap onEscape={undefined} onDeactivate={onDeactivate} />
    )
    await waitFor(() => expect(screen.getByRole("button", { name: "inside" })).toHaveFocus())

    rerender(<ToggleEscapeTrap onEscape={onEscape} onDeactivate={onDeactivate} />)
    await user.keyboard("{Escape}")

    expect(onEscape).toHaveBeenCalledOnce()
    expect(onDeactivate).not.toHaveBeenCalled()

    rerender(<ToggleEscapeTrap onEscape={undefined} onDeactivate={onDeactivate} />)
    await user.keyboard("{Escape}")

    expect(onEscape).toHaveBeenCalledOnce()
    expect(onDeactivate).toHaveBeenCalledOnce()
  })
})
