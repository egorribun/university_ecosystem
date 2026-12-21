type _MockedModuleType1 = typeof import("focus-trap")
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import { Dialog } from "@/components/ui/Dialog"
import { createStrictI18n } from "@/tests/helpers/lazyI18n"

// Keep the real focus-trap lifecycle; jsdom has no layout, so tabbability cannot depend on it.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { displayCheck: "none" },
      }),
  }
})

function renderDialog(open: boolean) {
  const { i18n } = createStrictI18n({ en: { common: { buttons: { close: "Dismiss" } } } })
  const ui = (isOpen: boolean) => (
    <I18nextProvider i18n={i18n}>
      <button type="button">Outside</button>
      <Dialog open={isOpen} onClose={vi.fn()} title="Settings" footer={<button>Confirm</button>}>
        body
      </Dialog>
    </I18nextProvider>
  )
  const view = render(ui(open))
  return { ...view, setOpen: (isOpen: boolean) => view.rerender(ui(isOpen)) }
}

describe("Dialog lifecycle", () => {
  it("names the close button from the common namespace", async () => {
    renderDialog(true)

    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeInTheDocument()
  })

  it("moves focus to the close button every time the dialog opens", async () => {
    const { setOpen } = renderDialog(true)
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toHaveFocus())

    setOpen(false)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    setOpen(true)
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toHaveFocus())
  })

  it("contains keyboard traversal in a dialog that was closed and opened again", async () => {
    const user = userEvent.setup()
    const { setOpen } = renderDialog(true)
    setOpen(false)
    setOpen(true)
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toHaveFocus())

    await user.tab({ shift: true })

    expect(screen.getByRole("button", { name: "Confirm" })).toHaveFocus()
  })
})
