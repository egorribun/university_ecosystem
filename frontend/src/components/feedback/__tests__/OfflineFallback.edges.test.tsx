import type { ReactElement } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import { NoConnection } from "@/components/feedback/OfflineFallback"
import { createI18nInstance } from "@/i18n/config"

function renderNoConnection(ui: ReactElement) {
  return render(<I18nextProvider i18n={createI18nInstance("en")}>{ui}</I18nextProvider>)
}

describe("OfflineFallback edge cases", () => {
  it("retries on click without submitting an enclosing form", () => {
    const onRetry = vi.fn()
    const onSubmit = vi.fn()

    renderNoConnection(
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
      >
        <NoConnection onRetry={onRetry} />
      </form>
    )

    expect(screen.getByText("No connection")).toBeInTheDocument()
    const retryButton = screen.getByRole("button", { name: "Try again" })
    fireEvent.click(retryButton)

    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(onRetry).toHaveBeenLastCalledWith()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("re-subscribes to online events when onRetry changes and stops when removed", () => {
    const firstRetry = vi.fn()
    const secondRetry = vi.fn()
    const i18n = createI18nInstance("en")
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NoConnection onRetry={firstRetry} />
      </I18nextProvider>
    )

    rerender(
      <I18nextProvider i18n={i18n}>
        <NoConnection onRetry={secondRetry} />
      </I18nextProvider>
    )
    fireEvent(window, new Event("online"))
    expect(firstRetry).not.toHaveBeenCalled()
    expect(secondRetry).toHaveBeenCalledTimes(1)
    expect(secondRetry).toHaveBeenLastCalledWith()

    rerender(
      <I18nextProvider i18n={i18n}>
        <NoConnection />
      </I18nextProvider>
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    fireEvent(window, new Event("online"))
    expect(firstRetry).not.toHaveBeenCalled()
    expect(secondRetry).toHaveBeenCalledTimes(1)
  })
})
