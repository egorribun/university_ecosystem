import type * as FocusTrap from "focus-trap"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState, type ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

vi.mock("@/api/news", () => ({
  createNews: mocks.createNews,
  uploadNewsImage: mocks.uploadNewsImage,
}))

import { NewsFormDialog } from "@/features/news/components/NewsFormDialog"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CLOSE_WAYS = ["Escape", "Cancel", "backdrop click"] as const
const DIRTY_FIELDS = ["title", "content", "title_en", "content_en", "image"] as const
type CloseWay = (typeof CLOSE_WAYS)[number]
type DirtyField = (typeof DIRTY_FIELDS)[number]

const onClose = vi.fn()

function renderDialog(overrides: Partial<ComponentProps<typeof NewsFormDialog>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const baseProps: ComponentProps<typeof NewsFormDialog> = {
    open: true,
    onClose,
    ...overrides,
  }
  const wrap = (props: ComponentProps<typeof NewsFormDialog>) => (
    <QueryClientProvider client={client}>
      <NewsFormDialog {...props} />
    </QueryClientProvider>
  )
  const view = render(wrap(baseProps))
  return {
    ...view,
    client,
    rerenderWithProps: (next: Partial<ComponentProps<typeof NewsFormDialog>>) => {
      view.rerender(wrap({ ...baseProps, ...next }))
    },
  }
}

const FIELD_LABELS: Record<Exclude<DirtyField, "image">, RegExp> = {
  title: /^news:form\.title\*?$/,
  content: /^news:form\.content\*?$/,
  title_en: /^news:form\.title_en\*?$/,
  content_en: /^news:form\.content_en\*?$/,
}

const field = (name: Exclude<DirtyField, "image">) => screen.getByLabelText(FIELD_LABELS[name])
const button = (name: string) => screen.getByRole("button", { name })
const question = () => screen.queryByRole("alertdialog")

function expectDiscardPrompt() {
  const dialog = screen.getByRole("alertdialog")
  expect(within(dialog).getByText("common:dialogs.unsavedChanges.title")).toBeInTheDocument()
  expect(within(dialog).getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
  expect(
    within(dialog).getByRole("button", { name: "common:buttons.keepEditing" })
  ).toBeInTheDocument()
  expect(
    within(dialog).getByRole("button", { name: "common:buttons.discardChanges" })
  ).toBeInTheDocument()
  return dialog
}

async function dirtyField(user: ReturnType<typeof userEvent.setup>, name: DirtyField) {
  if (name === "image") {
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected file input to be rendered")
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    return
  }
  await user.type(field(name), "Draft")
}

async function closeBy(user: ReturnType<typeof userEvent.setup>, way: CloseWay) {
  if (way === "Escape") return user.keyboard("{Escape}")
  if (way === "Cancel") return user.click(button("common:buttons.cancel"))
  const backdrop = screen.getAllByRole("presentation")[0]?.firstElementChild
  if (!backdrop) throw new Error("Expected dialog backdrop element")
  return user.click(backdrop)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:news-preview")
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  mocks.createNews.mockResolvedValue({ data: {} })
  mocks.uploadNewsImage.mockResolvedValue("https://example.test/uploaded.png")
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("closing the news creation form", () => {
  it.each(CLOSE_WAYS)("closes an untouched form immediately on %s", async (way) => {
    const user = userEvent.setup()
    renderDialog()

    await closeBy(user, way)

    expect(onClose).toHaveBeenCalledOnce()
    expect(question()).not.toBeInTheDocument()
  })

  describe.each(DIRTY_FIELDS)("after changing %s", (name) => {
    it.each(CLOSE_WAYS)("asks before closing on %s", async (way) => {
      const user = userEvent.setup()
      renderDialog()
      await dirtyField(user, name)

      await closeBy(user, way)

      expectDiscardPrompt()
      expect(onClose).not.toHaveBeenCalled()
    })
  })

  it("keeps typed text and the focus trap active when keeping editing via button click", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field("title"), "Draft title")
    await user.type(field("content"), "Draft content")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
    await user.click(button("common:buttons.keepEditing"))

    await waitFor(() => expect(question()).not.toBeInTheDocument())
    await waitFor(() => expect(field("content")).toHaveFocus())
    expect(onClose).not.toHaveBeenCalled()
    expect(field("title")).toHaveValue("Draft title")
    expect(field("content")).toHaveValue("Draft content")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
  })

  it("keeps typed text and the focus trap active when pressing Escape on the confirmation", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field("title"), "Draft title")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
    await waitFor(() => expect(button("common:buttons.keepEditing")).toHaveFocus())
    await user.keyboard("{Escape}")

    await waitFor(() => expect(question()).not.toBeInTheDocument())
    await waitFor(() => expect(field("title")).toHaveFocus())
    expect(onClose).not.toHaveBeenCalled()
    expect(field("title")).toHaveValue("Draft title")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
  })

  it("gives the focus back to the button that opened the form once discarded", async () => {
    const user = userEvent.setup()
    function Page() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            add news
          </button>
          <NewsFormDialog open={open} onClose={() => setOpen(false)} />
        </>
      )
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page />
      </QueryClientProvider>
    )
    await user.click(button("add news"))
    await user.type(field("title"), "Draft title")
    await user.keyboard("{Escape}")

    await user.click(button("common:buttons.discardChanges"))

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() => expect(button("add news")).toHaveFocus())
  })

  it("closes without creating news when changes are discarded", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field("title"), "Draft title")
    await user.type(field("content"), "Draft content")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
    await user.click(button("common:buttons.discardChanges"))

    expect(onClose).toHaveBeenCalledOnce()
    expect(mocks.createNews).not.toHaveBeenCalled()
    expect(mocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(question()).not.toBeInTheDocument()
  })

  it("closes without asking after typed text is erased back to empty", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field("title"), "Temporary")
    await user.clear(field("title"))

    await user.keyboard("{Escape}")

    expect(question()).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("stays open and asks nothing while submitting, then closes once resolved", async () => {
    const user = userEvent.setup()
    let finish!: () => void
    mocks.createNews.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    renderDialog()
    await user.type(field("title"), "Ready title")
    await user.type(field("content"), "Ready content")
    const publish = button("news:actions.publish")
    await waitFor(() => expect(publish).toBeEnabled())

    await user.click(publish)
    await waitFor(() => expect(mocks.createNews).toHaveBeenCalledOnce())

    // Busy, not disabled: the focus stays in the dialog, on the button pressed.
    expect(button("common:statuses.publishing")).toHaveFocus()
    expect(button("common:statuses.publishing")).toBeEnabled()

    await closeBy(user, "Escape")
    await closeBy(user, "backdrop click")

    expect(onClose).not.toHaveBeenCalled()
    expect(question()).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("common:statuses.publishing")
    expect(button("common:buttons.cancel")).toBeDisabled()
    expect(button("common:statuses.publishing")).toHaveAttribute("aria-disabled", "true")
    expect(button("common:statuses.publishing")).toHaveAttribute("aria-busy", "true")

    finish()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(question()).not.toBeInTheDocument()
  })

  it("drops an open confirmation when closed from outside and shows none on reopen", async () => {
    const user = userEvent.setup()
    const { rerenderWithProps } = renderDialog()
    await user.type(field("title"), "Draft title")
    await user.keyboard("{Escape}")
    expectDiscardPrompt()

    rerenderWithProps({ open: false })
    expect(question()).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    rerenderWithProps({ open: true })
    expect(question()).not.toBeInTheDocument()
    expect(field("title")).toHaveValue("")

    await user.keyboard("{Escape}")
    expect(question()).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledOnce()
  })
})
