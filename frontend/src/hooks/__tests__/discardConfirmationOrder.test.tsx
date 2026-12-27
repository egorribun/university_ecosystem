import type * as FocusTrap from "focus-trap"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useEffect, useState } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  createNews: vi.fn(),
  uploadNewsImage: vi.fn(),
}))

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<typeof FocusTrap>()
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
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "America/New_York",
}))
vi.mock("@/api/news", () => ({
  createNews: mocks.createNews,
  uploadNewsImage: mocks.uploadNewsImage,
}))

import { EventEditDialog } from "@/components/events/EventEditDialog"
import { NewsFormDialog } from "@/features/news/components/NewsFormDialog"
import { createI18nInstance } from "@/i18n/config"

const initialDraft = {
  title: "Workshop",
  title_en: "Workshop",
  description: "Hands-on.",
  location: "Room 305",
  event_type: "workshop",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  speaker: "Dr. Ivanova",
  image_url: "",
}

describe("discard confirmation sibling order", () => {
  it("returns focus to the opener when EventEditDialog closes behind the question", async () => {
    const user = userEvent.setup()
    function Page() {
      const [open, setOpen] = useState(false)
      useEffect(() => {
        const close = () => setOpen(false)
        window.addEventListener("test-close-dialog", close)
        return () => window.removeEventListener("test-close-dialog", close)
      }, [])
      return (
        <I18nextProvider i18n={createI18nInstance("en")}>
          <button type="button" onClick={() => setOpen(true)}>
            edit event
          </button>
          <EventEditDialog
            open={open}
            onClose={() => setOpen(false)}
            draft={{ ...initialDraft, speaker: "Updated speaker" }}
            openedDraft={initialDraft}
            setDraft={vi.fn()}
            onSave={vi.fn()}
            loading={false}
            imageLoading={false}
            newImage={null}
            setNewImage={vi.fn()}
            previewUrl={null}
          />
        </I18nextProvider>
      )
    }

    render(<Page />)
    const opener = screen.getByRole("button", { name: "edit event" })
    await user.click(opener)
    await user.keyboard("{Escape}")
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    act(() => {
      window.dispatchEvent(new Event("test-close-dialog"))
    })

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("returns focus to the opener when NewsFormDialog closes behind the question", async () => {
    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    function Page() {
      const [open, setOpen] = useState(false)
      useEffect(() => {
        const close = () => setOpen(false)
        window.addEventListener("test-close-dialog", close)
        return () => window.removeEventListener("test-close-dialog", close)
      }, [])
      return (
        <I18nextProvider i18n={createI18nInstance("en")}>
          <QueryClientProvider client={client}>
            <button type="button" onClick={() => setOpen(true)}>
              create news
            </button>
            <NewsFormDialog open={open} onClose={() => setOpen(false)} />
          </QueryClientProvider>
        </I18nextProvider>
      )
    }

    render(<Page />)
    const opener = screen.getByRole("button", { name: "create news" })
    await user.click(opener)
    await user.type(screen.getByLabelText(/^Title\s*\*$/), "Draft news")
    await user.keyboard("{Escape}")
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    act(() => {
      window.dispatchEvent(new Event("test-close-dialog"))
    })

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })
})
