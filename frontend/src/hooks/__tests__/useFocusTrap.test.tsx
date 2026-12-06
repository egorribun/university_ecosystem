import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useRef, useState } from "react"
import useFocusTrap from "../useFocusTrap"

describe("useFocusTrap", () => {
  afterEach(() => {
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  })

  it("focuses the initial element and restores focus on close", async () => {
    const user = userEvent.setup()

    const Trigger = () => {
      const [open, setOpen] = useState(false)
      const closeRef = useRef<HTMLButtonElement | null>(null)
      const containerRef = useFocusTrap<HTMLDivElement>({
        active: open,
        initialFocus: () => closeRef.current ?? document.body,
        fallbackFocus: () => closeRef.current ?? document.body,
        onDeactivate: () => setOpen(false),
      })

      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open drawer
          </button>
          {open && (
            <div ref={containerRef}>
              <button ref={closeRef} type="button">
                Close
              </button>
              <button type="button">Next</button>
            </div>
          )}
        </div>
      )
    }

    render(<Trigger />)

    const opener = screen.getByRole("button", { name: "Open drawer" })
    opener.focus()

    await user.click(opener)

    const closeButton = await screen.findByRole("button", { name: "Close" })
    const container = closeButton.parentElement
    expect(container).not.toBeNull()
    await waitFor(() => expect(container).toContainElement(document.activeElement as HTMLElement))

    await user.keyboard("{Escape}")

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument()
    )
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("invokes onDeactivate when trap deactivates", async () => {
    const user = userEvent.setup()
    const onDeactivate = vi.fn()

    const Wrapper = () => {
      const [active, setActive] = useState(true)
      const closeRef = useRef<HTMLButtonElement | null>(null)
      const containerRef = useFocusTrap<HTMLDivElement>({
        active,
        initialFocus: () => closeRef.current ?? document.body,
        onDeactivate: () => {
          onDeactivate()
          setActive(false)
        },
      })

      return (
        <div>
          {active && (
            <div ref={containerRef} tabIndex={-1}>
              <button ref={closeRef} type="button">
                Close trap
              </button>
            </div>
          )}
        </div>
      )
    }

    render(<Wrapper />)

    await user.keyboard("{Escape}")

    expect(onDeactivate).toHaveBeenCalledTimes(1)
  })

  it("reports when a nested trap takes over focus and when it hands focus back", async () => {
    const user = userEvent.setup()
    const onPause = vi.fn()
    const onUnpause = vi.fn()

    const Stack = () => {
      const [nested, setNested] = useState(false)
      const outerRef = useFocusTrap<HTMLDivElement>({ active: true, onPause, onUnpause })
      const nestedRef = useFocusTrap<HTMLDivElement>({ active: nested })
      return (
        <div>
          <div ref={outerRef}>
            <button type="button" onClick={() => setNested(true)}>
              Open nested
            </button>
          </div>
          {nested && (
            <div ref={nestedRef}>
              <button type="button" onClick={() => setNested(false)}>
                Close nested
              </button>
            </div>
          )}
        </div>
      )
    }

    render(<Stack />)
    await user.click(screen.getByRole("button", { name: "Open nested" }))
    const nestedContainer = screen.getByRole("button", { name: "Close nested" }).parentElement
    await waitFor(() =>
      expect(nestedContainer).toContainElement(document.activeElement as HTMLElement)
    )
    expect(onPause).toHaveBeenCalledOnce()
    expect(onUnpause).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "Close nested" }))
    await waitFor(() => expect(onUnpause).toHaveBeenCalledOnce())
    expect(onPause).toHaveBeenCalledOnce()
  })
})
