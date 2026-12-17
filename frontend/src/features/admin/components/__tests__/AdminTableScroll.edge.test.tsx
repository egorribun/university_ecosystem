import { act, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enAdmin from "@/i18n/locales/en/admin.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { AdminTableScroll } from "../AdminTableScroll"

interface StubResizeObserverRecord {
  callback: ResizeObserverCallback
  instance: ResizeObserver
}

const observers: StubResizeObserverRecord[] = []

beforeEach(() => {
  observers.length = 0
  vi.stubGlobal(
    "ResizeObserver",
    class StubResizeObserver implements ResizeObserver {
      observe() {}
      disconnect() {}
      unobserve() {}
      constructor(callback: ResizeObserverCallback) {
        observers.push({
          callback,
          instance: this,
        })
      }
    }
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("AdminTableScroll lazy i18n and overflow hint", () => {
  it("loads the admin namespace on demand to display the translated scroll hint when overflowing", () => {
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

    const region = screen.getByRole("region", { name: "Dead-letter queue" })
    Object.defineProperties(region, {
      scrollWidth: { configurable: true, value: 820 },
      clientWidth: { configurable: true, value: 360 },
    })

    const observer = observers[0]
    expect(observer).toBeDefined()
    act(() => observer?.callback([], observer.instance))

    const hint = screen.getByText(enAdmin.tableScrollHint)
    expect(hint).toBeInTheDocument()
    expect(hint.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
