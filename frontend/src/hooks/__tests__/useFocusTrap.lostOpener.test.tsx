import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { FocusTargetValueOrFalse } from "focus-trap"

import useFocusTrap from "@/hooks/useFocusTrap"

type FocusTrapModule = typeof import("focus-trap")

const capturedFocusTrapOptions = vi.hoisted(() => ({
  setReturnFocus: undefined as
    | ((nodeFocusedBeforeActivation: HTMLElement | SVGElement) => FocusTargetValueOrFalse)
    | undefined,
}))

// Keep the real focus-trap lifecycle; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<FocusTrapModule>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) => {
      if (typeof options?.setReturnFocus === "function") {
        capturedFocusTrapOptions.setReturnFocus = options.setReturnFocus
      }
      return actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      })
    },
  }
})

/** What happens to the element the dialog was opened from. */
type Opener = "stays" | "removed" | "disabled" | "never focused"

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

function Page({ opener }: { opener: Opener }) {
  const [open, setOpen] = useState(false)
  // Stays set after the dialog closed: what the dialog did used the button up.
  const [used, setUsed] = useState(false)
  return (
    <main id="main-content" tabIndex={-1}>
      {opener === "removed" && open ? null : (
        <button
          type="button"
          disabled={opener === "disabled" && used}
          onMouseDown={(event) => {
            // As in Safari: a click does not focus a button.
            if (opener === "never focused") event.preventDefault()
          }}
          onClick={() => {
            setOpen(true)
            setUsed(true)
          }}
        >
          Open
        </button>
      )}
      {open ? <TrappedDialog onClose={() => setOpen(false)} /> : null}
    </main>
  )
}

async function openAndClose(opener: Opener) {
  const user = userEvent.setup()
  render(<Page opener={opener} />)
  await user.click(screen.getByRole("button", { name: "Open" }))
  const close = screen.getByRole("button", { name: "Close" })
  await waitFor(() => expect(close).toHaveFocus())
  await user.click(close)
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
}

describe("useFocusTrap when the dialog's opener cannot take the focus back", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    capturedFocusTrapOptions.setReturnFocus = undefined
  })

  it("returns to an opener that is still there", async () => {
    await openAndClose("stays")
    await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toHaveFocus())
  })

  it.each<Opener>(["removed", "disabled", "never focused"])(
    "goes to the page content when the opener is %s, not to <body>",
    async (opener) => {
      await openAndClose(opener)
      await waitFor(() => expect(screen.getByRole("main")).toHaveFocus())
    }
  )

  it("returns false without throwing when document is undefined on focus return", async () => {
    const opener = document.createElement("button")
    render(<Page opener="stays" />)
    await userEvent.setup().click(screen.getByRole("button", { name: "Open" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toHaveFocus())

    const setReturnFocus = capturedFocusTrapOptions.setReturnFocus
    if (!setReturnFocus) throw new Error("Expected setReturnFocus callback")

    try {
      vi.stubGlobal("document", undefined)
      expect(setReturnFocus(opener)).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
