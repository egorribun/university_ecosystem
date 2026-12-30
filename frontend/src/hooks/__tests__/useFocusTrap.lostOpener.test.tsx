import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useRef, useState } from "react"
import { describe, expect, it, vi } from "vitest"

import useFocusTrap from "@/hooks/useFocusTrap"

type FocusTrapModule = typeof import("focus-trap")

// Keep the real focus-trap lifecycle; jsdom has no layout.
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

/** What happens to the element the dialog was opened from. */
type Opener = "stays" | "removed" | "disabled" | "never focused"

function TrappedDialog({
  onClose,
  fallbackReturnFocus,
}: {
  onClose: () => void
  fallbackReturnFocus?: () => HTMLElement | null
}) {
  const ref = useFocusTrap<HTMLDivElement>({
    active: true,
    onDeactivate: onClose,
    fallbackReturnFocus,
  })
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Edit">
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  )
}

function FallbackPage({ returnFallback }: { returnFallback: boolean }) {
  const [open, setOpen] = useState(false)
  const [used, setUsed] = useState(false)
  const fallbackRef = useRef<HTMLDivElement>(null)
  return (
    <main id="main-content" tabIndex={-1}>
      <div ref={fallbackRef} tabIndex={-1} role="region" aria-label="Fallback panel" />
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
      {open ? (
        <TrappedDialog
          onClose={() => setOpen(false)}
          fallbackReturnFocus={() => (returnFallback ? fallbackRef.current : null)}
        />
      ) : null}
    </main>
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

  it("does not throw when the document is gone before delayed focus return runs", () => {
    vi.useFakeTimers()
    try {
      const { unmount } = render(<Page opener="removed" />)
      const openButton = screen.getByRole("button", { name: "Open" })
      openButton.focus()
      fireEvent.click(openButton)
      expect(screen.getByRole("dialog")).toBeInTheDocument()

      unmount()
      vi.stubGlobal("document", undefined)

      expect(() => vi.runAllTimers()).not.toThrow()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it("returns to the custom fallback element when the opener is disabled", async () => {
    const user = userEvent.setup()
    render(<FallbackPage returnFallback />)
    await user.click(screen.getByRole("button", { name: "Open" }))
    const close = screen.getByRole("button", { name: "Close" })
    await waitFor(() => expect(close).toHaveFocus())
    await user.click(close)
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Fallback panel" })).toHaveFocus()
    )
    expect(screen.getByRole("main")).not.toHaveFocus()
  })

  it("falls back to the page content when fallbackReturnFocus returns null", async () => {
    const user = userEvent.setup()
    render(<FallbackPage returnFallback={false} />)
    await user.click(screen.getByRole("button", { name: "Open" }))
    const close = screen.getByRole("button", { name: "Close" })
    await waitFor(() => expect(close).toHaveFocus())
    await user.click(close)
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole("main")).toHaveFocus())
  })

  it.each(["disabled", "detached", "body"] as const)(
    "falls back to the page content when fallbackReturnFocus returns a %s element",
    async (kind) => {
      const user = userEvent.setup()
      const detached = document.createElement("button")
      function InvalidFallbackPage() {
        const [open, setOpen] = useState(false)
        const [used, setUsed] = useState(false)
        const disabledFallbackRef = useRef<HTMLButtonElement>(null)
        const getFallback = () => {
          if (kind === "disabled") return disabledFallbackRef.current
          if (kind === "detached") return detached
          return document.body
        }
        return (
          <main id="main-content" tabIndex={-1}>
            <button ref={disabledFallbackRef} type="button" disabled>
              Disabled fallback
            </button>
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
            {open ? (
              <TrappedDialog onClose={() => setOpen(false)} fallbackReturnFocus={getFallback} />
            ) : null}
          </main>
        )
      }
      render(<InvalidFallbackPage />)
      await user.click(screen.getByRole("button", { name: "Open" }))
      const close = screen.getByRole("button", { name: "Close" })
      await waitFor(() => expect(close).toHaveFocus())
      await user.click(close)
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
      await waitFor(() => expect(screen.getByRole("main")).toHaveFocus())
    }
  )
})
