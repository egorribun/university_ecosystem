import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import i18n from "@/i18n/config"
import { AdminTableScroll } from "../AdminTableScroll"

const size = { scroll: 0, client: 0 }
const observers: Array<{
  callback: ResizeObserverCallback
  observe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}> = []
const restoreProperties: Array<() => void> = []

function stubProperty(target: object, key: string, descriptor: PropertyDescriptor) {
  const previous = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { configurable: true, ...descriptor })
  restoreProperties.push(() => {
    if (previous) Object.defineProperty(target, key, previous)
    else Reflect.deleteProperty(target, key)
  })
}

beforeEach(() => {
  size.scroll = 300
  size.client = 300
  observers.length = 0
  stubProperty(HTMLElement.prototype, "scrollWidth", { get: () => size.scroll })
  stubProperty(HTMLElement.prototype, "clientWidth", { get: () => size.client })
  stubProperty(window, "ResizeObserver", {
    writable: true,
    value: class {
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, observe: this.observe, disconnect: this.disconnect })
      }
    },
  })
})

afterEach(() => {
  while (restoreProperties.length > 0) restoreProperties.pop()!()
})

function renderTable() {
  return render(
    <AdminTableScroll label="Dead-letter queue">
      <table aria-label="Dead-letter queue">
        <tbody>
          <tr>
            <td>job</td>
          </tr>
        </tbody>
      </table>
    </AdminTableScroll>
  )
}

const hint = () => i18n.t("admin:tableScrollHint")

describe("AdminTableScroll", () => {
  it("is a labelled region without a hint while the table fits", () => {
    renderTable()

    const region = screen.getByRole("region", { name: "Dead-letter queue" })
    expect(region).toHaveClass("overflow-x-auto")
    // The browser, not a tabindex, makes an overflowing scroll container focusable.
    expect(region).not.toHaveAttribute("tabindex")
    expect(region).toContainElement(screen.getByRole("table", { name: "Dead-letter queue" }))
    expect(screen.queryByText(hint())).not.toBeInTheDocument()
  })

  it("shows a visible hint above the region when the table is wider", () => {
    size.scroll = 820
    size.client = 358
    renderTable()

    expect(hint()).not.toBe("admin:tableScrollHint")
    const message = screen.getByText(hint())
    const region = screen.getByRole("region", { name: "Dead-letter queue" })
    expect(region).not.toHaveAttribute("tabindex")
    // The hint precedes the table, where a phone user sees it first.
    expect(message.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(message.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
  })

  it("re-measures when the container or the table resizes and disconnects on unmount", () => {
    const { unmount } = renderTable()
    const region = screen.getByRole("region", { name: "Dead-letter queue" })
    const [observer] = observers
    expect(observer!.observe.mock.calls.map(([element]) => element)).toEqual([
      region,
      screen.getByRole("table"),
    ])

    size.scroll = 900
    act(() => observer!.callback([], {} as ResizeObserver))
    expect(screen.getByText(hint())).toBeInTheDocument()

    size.scroll = 300
    act(() => observer!.callback([], {} as ResizeObserver))
    expect(screen.queryByText(hint())).not.toBeInTheDocument()

    unmount()
    expect(observer!.disconnect).toHaveBeenCalledOnce()
  })
})
