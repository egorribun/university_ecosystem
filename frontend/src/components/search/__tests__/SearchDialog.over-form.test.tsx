import { useState } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import { SearchDialog } from "@/components/search/SearchDialog"
import { Dialog, DialogContent } from "@/components/settings"
import { createI18nInstance } from "@/i18n/config"

type FocusTrapModule = typeof import("focus-trap")
type RouterModule = typeof import("@tanstack/react-router")

// Keep the real focus-trap stack and keyboard handling; jsdom has no layout.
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
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<RouterModule>()),
  useNavigate: () => vi.fn(),
}))
vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))

function PageWithOpenForm({ onClose }: { onClose: () => void }) {
  const [title, setTitle] = useState("")
  return (
    <>
      {/* The search dialog is mounted before the form opens, as in the app. */}
      <SearchDialog />
      <Dialog open onClose={onClose} keepTrapOnEscape>
        <DialogContent>
          <input aria-label="Title" value={title} onChange={(e) => setTitle(e.target.value)} />
        </DialogContent>
      </Dialog>
    </>
  )
}

describe("search opened over an open form dialog", () => {
  it("is painted above the form, and Escape gives the focus back with the text kept", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <I18nextProvider i18n={createI18nInstance("en")}>
        <QueryClientProvider client={new QueryClient()}>
          <PageWithOpenForm onClose={onClose} />
        </QueryClientProvider>
      </I18nextProvider>
    )
    const title = screen.getByRole("textbox", { name: "Title" })
    await user.type(title, "Draft title")

    act(() => {
      fireEvent.keyDown(title, { key: "k", ctrlKey: true })
    })
    const search = screen.getByRole("textbox", { name: "Search the application" })
    await waitFor(() => expect(search).toHaveFocus())

    // Both layers use z-modal, so the one later in <body> is on top.
    const form = title.closest('[role="dialog"]')!
    const overlay = search.closest('[role="dialog"]')!
    expect(form.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    await user.keyboard("{Escape}")
    await waitFor(() => expect(search).not.toBeInTheDocument())
    await waitFor(() => expect(title).toHaveFocus())
    expect(title).toHaveValue("Draft title")
    expect(onClose).not.toHaveBeenCalled()
  })
})
