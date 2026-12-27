import { useState } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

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

function Panel({ onEscape }: { onEscape?: (() => void) | undefined }) {
  const ref = useFocusTrap<HTMLDivElement>({ active: true, onEscape })
  return (
    <>
      <div ref={ref}>
        <button type="button">first</button>
        <button type="button">last</button>
      </div>
      <button type="button">outside</button>
    </>
  )
}

const first = () => screen.getByRole("button", { name: "first" })
const last = () => screen.getByRole("button", { name: "last" })

describe("useFocusTrap onEscape", () => {
  it("answers every Escape and keeps the focus inside", async () => {
    const user = userEvent.setup()
    const onEscape = vi.fn()
    render(<Panel onEscape={onEscape} />)
    await waitFor(() => expect(first()).toHaveFocus())

    await user.keyboard("{Escape}")
    await user.keyboard("{Escape}")

    expect(onEscape).toHaveBeenCalledTimes(2)
    await user.tab()
    await user.tab()
    expect(first()).toHaveFocus()
    expect(last()).not.toHaveFocus()
  })

  it("marks the Escape it answered as handled", async () => {
    const seen = vi.fn()
    const listener = (event: KeyboardEvent) => seen(event.defaultPrevented)
    const user = userEvent.setup()
    render(<Panel onEscape={() => undefined} />)
    await waitFor(() => expect(first()).toHaveFocus())
    window.addEventListener("keydown", listener)

    await user.keyboard("{Escape}")

    window.removeEventListener("keydown", listener)
    expect(seen).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("leaves an Escape that something inside has already taken", async () => {
    const user = userEvent.setup()
    const onEscape = vi.fn()
    function Harness() {
      const ref = useFocusTrap<HTMLDivElement>({ active: true, onEscape })
      return (
        <div ref={ref}>
          <button
            type="button"
            onKeyDown={(event) => {
              if (event.key === "Escape") event.preventDefault()
            }}
          >
            open list
          </button>
        </div>
      )
    }
    render(<Harness />)
    await waitFor(() => expect(screen.getByRole("button", { name: "open list" })).toHaveFocus())

    await user.keyboard("{Escape}")

    expect(onEscape).not.toHaveBeenCalled()
  })

  it("calls the newest answer after a rerender", async () => {
    const user = userEvent.setup()
    const earlier = vi.fn()
    const later = vi.fn()
    const view = render(<Panel onEscape={earlier} />)
    await waitFor(() => expect(first()).toHaveFocus())

    view.rerender(<Panel onEscape={later} />)
    await user.keyboard("{Escape}")

    expect(earlier).not.toHaveBeenCalled()
    expect(later).toHaveBeenCalledOnce()
  })

  it("releases the trap on Escape without it, as before", async () => {
    const user = userEvent.setup()
    function OpenHarness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            open
          </button>
          {open && <Panel />}
        </>
      )
    }
    render(<OpenHarness />)
    const opener = screen.getByRole("button", { name: "open" })
    await user.click(opener)
    await waitFor(() => expect(first()).toHaveFocus())

    await user.keyboard("{Escape}")
    await waitFor(() => expect(opener).toHaveFocus())
    await user.tab()
    expect(first()).toHaveFocus()
    await user.tab()
    expect(last()).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("button", { name: "outside" })).toHaveFocus()
  })
})

describe("useFocusTrap escape without onEscape", () => {
  it("leaves an Escape that something inside has already taken", async () => {
    const user = userEvent.setup()
    const onDeactivate = vi.fn()
    function Harness() {
      const [open, setOpen] = useState(true)
      const ref = useFocusTrap<HTMLDivElement>({ active: true, onDeactivate })
      return (
        <>
          <div ref={ref}>
            <button
              type="button"
              onKeyDown={(event) => {
                if (event.key === "Escape" && open) event.preventDefault()
              }}
            >
              list trigger
            </button>
            <button type="button" onClick={() => setOpen(false)}>
              close list
            </button>
          </div>
          <button type="button">outside</button>
        </>
      )
    }
    render(<Harness />)
    const listTrigger = screen.getByRole("button", { name: "list trigger" })
    const closeList = screen.getByRole("button", { name: "close list" })
    await waitFor(() => expect(listTrigger).toHaveFocus())

    await user.keyboard("{Escape}")

    expect(onDeactivate).not.toHaveBeenCalled()
    expect(listTrigger).toHaveFocus()
    await user.tab()
    expect(closeList).toHaveFocus()
    await user.tab()
    expect(listTrigger).toHaveFocus()

    await user.click(closeList)
    await user.keyboard("{Escape}")

    expect(onDeactivate).toHaveBeenCalledOnce()
  })
})
