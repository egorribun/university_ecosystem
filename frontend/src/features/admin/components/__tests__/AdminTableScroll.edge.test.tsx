import { act, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import enAdmin from "@/i18n/locales/en/admin.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { AdminTableScroll } from "../AdminTableScroll"

const size = { scroll: 0, client: 0 }

interface StubResizeObserverRecord {
  callback: ResizeObserverCallback
  instance: ResizeObserver
}

const observers: StubResizeObserverRecord[] = []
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
    value: class StubResizeObserver implements ResizeObserver {
      observe() {}
      disconnect() {}
      unobserve() {}
      constructor(callback: ResizeObserverCallback) {
        observers.push({
          callback,
          instance: this,
        })
      }
    },
  })
})

afterEach(() => {
  while (restoreProperties.length > 0) restoreProperties.pop()?.()
})

describe("AdminTableScroll lazy i18n and overflow transitions", () => {
  it("loads the admin namespace on demand to display the translated scroll hint when overflowing", () => {
    size.scroll = 820
    size.client = 360
    const instance = createLazyI18n({ admin: enAdmin })

    render(
      <I18nextProvider i18n={instance}>
        <AdminTableScroll label="Dead-letter queue">
          <table aria-label="Dead-letter queue">
            <tbody>
              <tr>
                <td>entry</td>
              </tr>
            </tbody>
          </table>
        </AdminTableScroll>
      </I18nextProvider>
    )

    const hint = screen.getByText(enAdmin.tableScrollHint)
    const region = screen.getByRole("region", { name: "Dead-letter queue" })
    expect(hint).toBeInTheDocument()
    expect(hint.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("toggles the lazy-loaded hint across resize notifications", () => {
    const instance = createLazyI18n({ admin: enAdmin })

    render(
      <I18nextProvider i18n={instance}>
        <AdminTableScroll label="Audit log">
          <table aria-label="Audit log">
            <tbody>
              <tr>
                <td>row</td>
              </tr>
            </tbody>
          </table>
        </AdminTableScroll>
      </I18nextProvider>
    )

    expect(screen.queryByText(enAdmin.tableScrollHint)).not.toBeInTheDocument()
    const observer = observers[0]
    expect(observer).toBeDefined()

    size.scroll = 960
    act(() => observer?.callback([], observer.instance))
    expect(screen.getByText(enAdmin.tableScrollHint)).toBeInTheDocument()

    size.scroll = 300
    act(() => observer?.callback([], observer.instance))
    expect(screen.queryByText(enAdmin.tableScrollHint)).not.toBeInTheDocument()
  })
})
