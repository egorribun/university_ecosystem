import { render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  activate: vi.fn(),
  deactivate: vi.fn(),
  options: undefined as
    | {
        fallbackFocus: HTMLElement | (() => HTMLElement)
        initialFocus?: false
        onDeactivate: () => void
        onPause: () => void
        onUnpause: () => void
        allowOutsideClick: boolean
        returnFocusOnDeactivate: boolean
        escapeDeactivates: boolean | ((event: KeyboardEvent) => boolean)
      }
    | undefined,
}))

vi.mock("focus-trap", () => ({
  createFocusTrap: vi.fn((_container: HTMLElement, options: NonNullable<typeof mocks.options>) => {
    mocks.options = options
    return {
      activate: mocks.activate,
      deactivate: (...args: unknown[]) => {
        mocks.deactivate(...args)
        options.onDeactivate()
      },
    }
  }),
}))

import useFocusTrap from "@/hooks/useFocusTrap"

function TrapHarness({
  active,
  tabIndex = -1,
  initialFocus,
  fallbackFocus,
  onDeactivate,
  onPause,
  onUnpause,
  escapeDeactivates,
}: {
  active: boolean
  tabIndex?: number
  initialFocus?: false
  fallbackFocus?: HTMLElement
  onDeactivate?: () => void
  onPause?: () => void
  onUnpause?: () => void
  escapeDeactivates?: boolean
}) {
  const ref = useFocusTrap<HTMLDivElement>({
    active,
    initialFocus,
    fallbackFocus,
    onDeactivate,
    onPause,
    onUnpause,
    allowOutsideClick: false,
    returnFocus: false,
    escapeDeactivates,
  })
  return <div ref={ref} tabIndex={tabIndex} />
}

function DefaultsHarness() {
  const ref = useFocusTrap<HTMLDivElement>({ active: true })
  return <div ref={ref} />
}

describe("useFocusTrap deterministic lifecycle", () => {
  it("does not create or activate a trap when mounted inactive", () => {
    mocks.options = undefined

    const { rerender } = render(<TrapHarness active={false} />)

    expect(mocks.options).toBeUndefined()
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.deactivate).not.toHaveBeenCalled()

    rerender(<TrapHarness active />)

    expect(mocks.activate).toHaveBeenCalledOnce()
  })

  it("activates with default fallback focus and cleans up on an active-state change", () => {
    const onDeactivate = vi.fn()
    const { container, rerender } = render(
      <TrapHarness active initialFocus={false} onDeactivate={onDeactivate} />
    )

    expect(mocks.activate).toHaveBeenCalledOnce()
    expect(mocks.options?.initialFocus).toBe(false)
    expect(mocks.options?.allowOutsideClick).toBe(false)
    expect(mocks.options?.returnFocusOnDeactivate).toBe(false)
    const fallback = mocks.options?.fallbackFocus as () => HTMLElement
    expect(fallback()).toBe(container.firstElementChild)

    rerender(<TrapHarness active={false} onDeactivate={onDeactivate} />)
    expect(mocks.deactivate).toHaveBeenCalledWith()

    mocks.options?.onDeactivate()
    expect(onDeactivate).toHaveBeenCalledOnce()
  })

  it("honors an explicit fallback target and cleans up the active trap", () => {
    const fallback = document.createElement("button")
    const { unmount } = render(
      <TrapHarness active tabIndex={0} fallbackFocus={fallback} escapeDeactivates={false} />
    )

    expect((mocks.options?.fallbackFocus as () => unknown)()).toBe(fallback)
    expect(mocks.options?.initialFocus).toBeUndefined()
    expect(mocks.options?.escapeDeactivates).toBe(false)
    unmount()
    expect(mocks.deactivate).toHaveBeenCalled()
  })

  it("preserves an already keyboard-focusable container in the default fallback", () => {
    const { container } = render(<TrapHarness active tabIndex={0} />)

    const fallback = mocks.options?.fallbackFocus as () => HTMLElement
    const target = fallback()

    expect(target).toBe(container.firstElementChild)
    expect(target.tabIndex).toBe(0)
  })

  it("refreshes callback and initial-focus refs when props change", () => {
    const firstDeactivate = vi.fn()
    const nextDeactivate = vi.fn()
    const { rerender } = render(
      <TrapHarness active initialFocus={false} onDeactivate={firstDeactivate} />
    )

    // The trap itself is intentionally not recreated for callback changes;
    // the ref-sync effect must still make its existing callback current.
    rerender(<TrapHarness active initialFocus={undefined} onDeactivate={nextDeactivate} />)
    mocks.options?.onDeactivate()
    expect(firstDeactivate).not.toHaveBeenCalled()
    expect(nextDeactivate).toHaveBeenCalledOnce()

    // Re-activating after the prop update must omit initialFocus entirely when
    // it is undefined (rather than passing an own property with undefined).
    rerender(<TrapHarness active={false} initialFocus={undefined} onDeactivate={nextDeactivate} />)
    rerender(<TrapHarness active initialFocus={undefined} onDeactivate={nextDeactivate} />)
    expect(Object.prototype.hasOwnProperty.call(mocks.options, "initialFocus")).toBe(false)
  })

  it("forwards stack pauses to the latest callbacks without recreating the trap", () => {
    const firstPause = vi.fn()
    const nextPause = vi.fn()
    const onUnpause = vi.fn()
    const { rerender } = render(<TrapHarness active onPause={firstPause} onUnpause={onUnpause} />)
    const options = mocks.options

    options?.onPause()
    options?.onUnpause()
    expect(firstPause).toHaveBeenCalledOnce()
    expect(onUnpause).toHaveBeenCalledOnce()

    rerender(<TrapHarness active onPause={nextPause} />)
    expect(mocks.options).toBe(options)
    options?.onPause()
    expect(firstPause).toHaveBeenCalledOnce()
    expect(nextPause).toHaveBeenCalledOnce()
    // Removed callbacks are skipped safely without throwing.
    expect(() => options?.onUnpause()).not.toThrow()
    expect(onUnpause).toHaveBeenCalledOnce()
  })

  it("deactivates safely when no callback is supplied", () => {
    render(<TrapHarness active />)
    const onDeactivate = mocks.options?.onDeactivate

    expect(onDeactivate).toBeTypeOf("function")
    expect(() => onDeactivate?.()).not.toThrow()
  })

  it("lets outside clicks through, restores focus and closes on Escape by default", () => {
    render(<DefaultsHarness />)

    expect(mocks.options?.allowOutsideClick).toBe(true)
    expect(mocks.options?.returnFocusOnDeactivate).toBe(true)
    expect(typeof mocks.options?.escapeDeactivates).toBe("function")
    const escapeDeactivates = mocks.options?.escapeDeactivates
    if (typeof escapeDeactivates !== "function") {
      throw new Error("Expected escapeDeactivates to be a function")
    }
    const escape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    expect(escapeDeactivates(escape)).toBe(true)
    const prevented = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    prevented.preventDefault()
    expect(escapeDeactivates(prevented)).toBe(false)
  })

  it("makes a container without a tabindex programmatically focusable as the default fallback", () => {
    const { container } = render(<DefaultsHarness />)
    const root = container.firstElementChild as HTMLElement
    expect(root).not.toHaveAttribute("tabindex")

    const fallback = mocks.options?.fallbackFocus as () => HTMLElement

    expect(fallback()).toBe(root)
    expect(root).toHaveAttribute("tabindex", "-1")
  })

  it("does not deactivate a trap that failed to activate", () => {
    mocks.activate.mockImplementationOnce(() => {
      throw new Error("container is not focusable")
    })
    mocks.deactivate.mockClear()

    const { unmount } = render(<DefaultsHarness />)
    unmount()

    expect(mocks.deactivate).not.toHaveBeenCalled()
  })
})
