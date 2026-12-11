import { fireEvent, render, screen, waitFor } from "@testing-library/react"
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

  it("includes focusable elements inside an open shadow root in tabbable traversal", async () => {
    const rects = vi
      .spyOn(HTMLElement.prototype, "getClientRects")
      .mockReturnValue([{ width: 10, height: 10 }] as unknown as DOMRectList)
    try {
      const user = userEvent.setup()

      const ShadowTrap = () => {
        const containerRef = useFocusTrap<HTMLDivElement>({ active: true })
        return (
          <div ref={containerRef}>
            <div
              data-testid="shadow-host"
              ref={(el) => {
                if (el && !el.shadowRoot) {
                  const shadow = el.attachShadow({ mode: "open" })
                  const btn = document.createElement("button")
                  btn.type = "button"
                  btn.textContent = "Shadow action"
                  shadow.appendChild(btn)
                }
              }}
            />
          </div>
        )
      }

      render(<ShadowTrap />)
      const host = screen.getByTestId("shadow-host")
      await waitFor(() => expect(host.shadowRoot?.activeElement?.textContent).toBe("Shadow action"))
      await user.tab()
      expect(host.shadowRoot?.activeElement?.textContent).toBe("Shadow action")
    } finally {
      rects.mockRestore()
    }
  })

  it("keeps the focus trap stable across renders with inline fallbackFocus and supports non-function fallbackFocus", async () => {
    const onPause = vi.fn()
    const onDeactivate = vi.fn()

    const UnstablePropHost = ({ count }: { count: number }) => {
      const containerRef = useFocusTrap<HTMLDivElement>({
        active: true,
        fallbackFocus: "#explicit-fallback",
        onDeactivate,
        onPause,
      })
      const inlineFallbackRef = useFocusTrap<HTMLDivElement>({
        active: true,
        fallbackFocus: () => "#inline-fallback",
        onDeactivate,
      })
      const emptyContainerRef = useFocusTrap<HTMLDivElement>({
        active: true,
        fallbackFocus: "#external-fallback",
      })
      return (
        <div>
          <span data-testid="count">{count}</span>
          <div ref={containerRef}>
            <button id="explicit-fallback" type="button">
              Explicit
            </button>
          </div>
          <div ref={inlineFallbackRef}>
            <button id="inline-fallback" type="button">
              Inline
            </button>
          </div>
          <div ref={emptyContainerRef}>
            <span>No tabbables</span>
          </div>
          <div id="external-fallback" tabIndex={-1}>
            External fallback
          </div>
        </div>
      )
    }

    const { rerender } = render(<UnstablePropHost count={1} />)
    onDeactivate.mockClear()
    rerender(<UnstablePropHost count={2} />)
    expect(onDeactivate).not.toHaveBeenCalled()
  })

  it("catches trap.activate() errors gracefully when the container is hidden", () => {
    const HiddenTrap = () => {
      const containerRef = useFocusTrap<HTMLDivElement>({
        active: true,
        fallbackFocus: () => "#nonexistent-fallback",
      })
      return <div ref={containerRef} style={{ display: "none" }} />
    }

    expect(() => render(<HiddenTrap />)).not.toThrow()
  })

  it("preserves explicit container tabIndex >= 0 when falling back without onDeactivate", async () => {
    const rects = vi
      .spyOn(HTMLElement.prototype, "getClientRects")
      .mockReturnValue([{ width: 10, height: 10 }] as unknown as DOMRectList)
    try {
      const FallbackContainerTrap = () => {
        const containerRef = useFocusTrap<HTMLDivElement>({ active: true })
        return (
          <div ref={containerRef} role="tabpanel" tabIndex={0} data-testid="trap-root">
            <span>No tabbable children</span>
          </div>
        )
      }

      render(<FallbackContainerTrap />)
      const trapRoot = screen.getByTestId("trap-root")
      expect(trapRoot.tabIndex).toBe(0)
      await waitFor(() => expect(document.activeElement).toBe(trapRoot))

      fireEvent.keyDown(document, { key: "Escape" })
      expect(trapRoot.tabIndex).toBe(0)
    } finally {
      rects.mockRestore()
    }
  })
})
