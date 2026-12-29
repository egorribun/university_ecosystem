import type * as FocusTrap from "focus-trap"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState, type ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  fetchNewsItem: vi.fn(),
  updateNews: vi.fn(),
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
  fetchNewsItem: mocks.fetchNewsItem,
  updateNews: mocks.updateNews,
  uploadNewsImage: mocks.uploadNewsImage,
}))

import { NewsDetailEditDialog } from "@/components/news/NewsDetailEditDialog"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CLOSE_WAYS = ["Escape", "Cancel", "backdrop click"] as const
const DIRTY_FIELDS = ["title", "content", "title_en", "content_en", "image"] as const
const LANGUAGES = ["ru", "en"] as const
type CloseWay = (typeof CLOSE_WAYS)[number]
type DirtyField = (typeof DIRTY_FIELDS)[number]

const initialData = {
  title: "Localized title",
  content: "Localized content",
  title_en: "English display title",
  content_en: "English display content",
  image_url: "https://example.test/initial-cover.png",
}

const sourceRecord = {
  id: "news-1",
  title: "Russian source title",
  content: "Russian source content",
  title_en: "Russian source English title",
  content_en: "Russian source English content",
  image_url: "https://example.test/source-cover.png",
}

const onClose = vi.fn()
const onSuccess = vi.fn()
const onError = vi.fn()

function renderDialog(overrides: Partial<ComponentProps<typeof NewsDetailEditDialog>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const baseProps: ComponentProps<typeof NewsDetailEditDialog> = {
    open: true,
    onClose,
    newsId: "news-1",
    language: "ru",
    initialData,
    onSuccess,
    onError,
    ...overrides,
  }
  const wrap = (props: ComponentProps<typeof NewsDetailEditDialog>) => (
    <QueryClientProvider client={client}>
      <NewsDetailEditDialog {...props} />
    </QueryClientProvider>
  )
  const view = render(wrap(baseProps))
  return {
    ...view,
    client,
    rerenderWithProps: (next: Partial<ComponentProps<typeof NewsDetailEditDialog>>) => {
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

async function waitForForm(language: (typeof LANGUAGES)[number]) {
  const expectedTitle = language === "en" ? sourceRecord.title : initialData.title
  await waitFor(() => expect(field("title")).toHaveValue(expectedTitle))
  return expectedTitle
}

async function dirtyField(user: ReturnType<typeof userEvent.setup>, name: DirtyField) {
  if (name === "image") {
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected file input to be rendered")
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    await screen.findByRole("button", { name: "common:buttons.changePhoto" })
    return
  }
  await user.type(field(name), "!")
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
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:staged-cover")
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  mocks.fetchNewsItem.mockResolvedValue({ status: 200, data: sourceRecord })
  mocks.updateNews.mockResolvedValue({ data: { ...sourceRecord } })
  mocks.uploadNewsImage.mockResolvedValue("https://example.test/uploaded.png")
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("closing the news edit form", () => {
  describe.each(LANGUAGES)("in %s mode when untouched", (language) => {
    it.each(CLOSE_WAYS)("closes immediately on %s", async (way) => {
      const user = userEvent.setup()
      renderDialog({ language })
      await waitForForm(language)

      await closeBy(user, way)

      expect(onClose).toHaveBeenCalledOnce()
      expect(question()).not.toBeInTheDocument()
    })
  })

  describe("when the English source is unavailable", () => {
    it.each(CLOSE_WAYS)("closes immediately on %s while still loading", async (way) => {
      mocks.fetchNewsItem.mockReturnValueOnce(new Promise(() => undefined))
      const user = userEvent.setup()
      renderDialog({ language: "en" })
      expect(screen.getByRole("status")).toHaveTextContent("common:statuses.loading")

      await closeBy(user, way)

      expect(onClose).toHaveBeenCalledOnce()
      expect(question()).not.toBeInTheDocument()
    })

    it.each(CLOSE_WAYS)("closes immediately on %s after source loading fails", async (way) => {
      mocks.fetchNewsItem.mockRejectedValueOnce(new Error("source unavailable"))
      const user = userEvent.setup()
      renderDialog({ language: "en" })
      expect(await screen.findByRole("alert")).toHaveTextContent("common:errors.generic")

      await closeBy(user, way)

      expect(onClose).toHaveBeenCalledOnce()
      expect(question()).not.toBeInTheDocument()
    })
  })

  describe.each(LANGUAGES)("in %s mode when edited", (language) => {
    describe.each(DIRTY_FIELDS)("after changing %s", (name) => {
      it.each(CLOSE_WAYS)("asks before closing on %s", async (way) => {
        const user = userEvent.setup()
        renderDialog({ language })
        await waitForForm(language)
        await dirtyField(user, name)

        await closeBy(user, way)

        expectDiscardPrompt()
        expect(onClose).not.toHaveBeenCalled()
      })
    })
  })

  it("keeps edited values and the focus trap active when keeping editing via button click", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field("title"), "!")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
    await user.click(button("common:buttons.keepEditing"))

    await waitFor(() => expect(question()).not.toBeInTheDocument())
    await waitFor(() => expect(field("title")).toHaveFocus())
    expect(onClose).not.toHaveBeenCalled()
    expect(field("title")).toHaveValue(`${initialData.title}!`)

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
  })

  it("keeps edited values and the focus trap active when pressing Escape on the confirmation", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field("title"), "!")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
    await waitFor(() => expect(button("common:buttons.keepEditing")).toHaveFocus())
    await user.keyboard("{Escape}")

    await waitFor(() => expect(question()).not.toBeInTheDocument())
    await waitFor(() => expect(field("title")).toHaveFocus())
    expect(onClose).not.toHaveBeenCalled()
    expect(field("title")).toHaveValue(`${initialData.title}!`)

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
  })

  it("closes without saving and clears a staged image preview once discarded", async () => {
    const user = userEvent.setup()
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL")
    renderDialog()
    await user.type(field("title"), "!")
    await dirtyField(user, "image")
    expect(button("common:buttons.changePhoto")).toBeInTheDocument()
    expect(button("common:buttons.reset")).toBeInTheDocument()
    expect(screen.getByRole("img", { name: "news:alt.editPreview" })).toHaveAttribute(
      "src",
      "blob:staged-cover"
    )

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
    await user.click(button("common:buttons.discardChanges"))

    expect(onClose).toHaveBeenCalledOnce()
    expect(mocks.updateNews).not.toHaveBeenCalled()
    expect(mocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:staged-cover")
    expect(screen.queryByRole("button", { name: "common:buttons.reset" })).not.toBeInTheDocument()
    expect(button("common:buttons.uploadPhoto")).toBeInTheDocument()
    expect(screen.getByRole("img", { name: "news:alt.editPreview" })).toHaveAttribute(
      "src",
      initialData.image_url
    )
    expect(document.querySelector<HTMLInputElement>('input[type="file"]')).toHaveValue("")
  })

  it.each(LANGUAGES)(
    "closes without asking in %s mode when text is typed back to the opened value",
    async (language) => {
      const user = userEvent.setup()
      renderDialog({ language })
      const openedTitle = await waitForForm(language)

      await user.type(field("title"), "!{Backspace}")
      expect(field("title")).toHaveValue(openedTitle)
      await user.keyboard("{Escape}")

      expect(question()).not.toBeInTheDocument()
      expect(onClose).toHaveBeenCalledOnce()
    }
  )

  it("closes without asking after a picked image is reset", async () => {
    const user = userEvent.setup()
    renderDialog()
    await dirtyField(user, "image")
    await user.click(button("common:buttons.reset"))

    await user.keyboard("{Escape}")

    expect(question()).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledOnce()
  })

  function holdSave() {
    let finish!: () => void
    let fail!: () => void
    mocks.updateNews.mockReturnValueOnce(
      new Promise<{ data: typeof sourceRecord }>((resolve, reject) => {
        finish = () => resolve({ data: { ...sourceRecord } })
        fail = () => reject(new Error("no answer"))
      })
    )
    return { finish: () => finish(), fail: () => fail() }
  }

  async function save(user: ReturnType<typeof userEvent.setup>) {
    await user.type(field("title"), "!")
    await user.click(button("common:buttons.save"))
    await waitFor(() => expect(mocks.updateNews).toHaveBeenCalledOnce())
  }

  it.each(CLOSE_WAYS)(
    "asks nothing on %s while a save runs, and closes once it has landed",
    async (way) => {
      const user = userEvent.setup()
      const held = holdSave()
      renderDialog()
      await save(user)

      await closeBy(user, way)

      expect(question()).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()
      expect(button("common:buttons.cancel")).toBeDisabled()
      expect(button("common:buttons.saving")).toBeInTheDocument()

      held.finish()
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(onSuccess).toHaveBeenCalledWith("news:notifications.updated")
      expect(onError).not.toHaveBeenCalled()
    }
  )

  it("says it is saving, takes no more typing and keeps the focus", async () => {
    const user = userEvent.setup()
    const held = holdSave()
    renderDialog()
    await save(user)

    const fields = screen.getByRole("dialog").querySelectorAll("input, textarea")
    expect(fields.length).toBeGreaterThan(3)
    for (const element of fields) expect(element).toBeDisabled()
    expect(screen.getByRole("status")).toHaveTextContent("common:statuses.saving")
    expect(button("common:buttons.saving")).toHaveFocus()
    // Not natively disabled: a browser would drop the focus from it.
    expect(button("common:buttons.saving")).toBeEnabled()
    expect(button("common:buttons.saving")).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      held.fail()
    })
    for (const element of fields) expect(element).toBeEnabled()
  })

  it("keeps the typed text when the save then fails", async () => {
    const user = userEvent.setup()
    const held = holdSave()
    renderDialog()
    await save(user)
    await user.keyboard("{Escape}")

    held.fail()

    await waitFor(() => expect(onError).toHaveBeenCalledOnce())
    expect(field("title")).toHaveValue(`${initialData.title}!`)
    expect(onClose).not.toHaveBeenCalled()
    expect(button("common:buttons.cancel")).toBeEnabled()
  })

  it("closes the form its own save was made from", async () => {
    const user = userEvent.setup()
    const held = holdSave()
    renderDialog()
    await save(user)

    held.finish()

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("asks about, and does not close, a form opened again while the earlier save runs", async () => {
    const user = userEvent.setup()
    const held = holdSave()
    const { rerenderWithProps } = renderDialog()
    await save(user)
    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })
    await user.type(field("title"), "?")

    await user.keyboard("{Escape}")
    expectDiscardPrompt()
    await user.click(button("common:buttons.keepEditing"))
    held.finish()

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(onClose).not.toHaveBeenCalled()
    expect(field("title")).toHaveValue(`${initialData.title}?`)
  })

  it("does not put a late refusal as outdated on the form opened again", async () => {
    const user = userEvent.setup()
    let refuse!: () => void
    mocks.updateNews.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        refuse = () => reject({ isAxiosError: true, response: { status: 412 } })
      })
    )
    const { rerenderWithProps } = renderDialog()
    await save(user)
    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })

    await act(async () => {
      refuse()
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(button("common:buttons.save")).toBeEnabled()
    // The refused save is still a save that failed.
    expect(onError).toHaveBeenCalledWith("news:notifications.savedError")
  })

  it("does not close the form when language changes while an earlier save runs", async () => {
    const user = userEvent.setup()
    const held = holdSave()
    const { rerenderWithProps } = renderDialog({ language: "ru" })
    await save(user)

    rerenderWithProps({ language: "en" })
    await screen.findByDisplayValue(sourceRecord.title)

    await act(async () => {
      held.finish()
    })

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(onClose).not.toHaveBeenCalled()
  })

  it("re-enables saving on a reopened form and keeps a newer save busy if the earlier one settles first", async () => {
    const user = userEvent.setup()
    const held1 = holdSave()
    const held2 = holdSave()
    const { rerenderWithProps } = renderDialog()
    await save(user)
    expect(button("common:buttons.saving")).toHaveAttribute("aria-disabled", "true")

    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })

    expect(button("common:buttons.save")).toBeEnabled()
    expect(button("common:buttons.uploadPhoto")).toBeEnabled()

    await user.type(field("title"), "?")
    await user.click(button("common:buttons.save"))
    await waitFor(() => expect(mocks.updateNews).toHaveBeenCalledTimes(2))
    expect(button("common:buttons.saving")).toHaveAttribute("aria-disabled", "true")

    await act(async () => {
      held1.finish()
    })

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(onClose).not.toHaveBeenCalled()
    expect(button("common:buttons.saving")).toHaveAttribute("aria-disabled", "true")

    await act(async () => {
      held2.finish()
    })

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("gives the focus back to the button that opened the form once discarded", async () => {
    const user = userEvent.setup()
    function Page() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            edit news
          </button>
          <NewsDetailEditDialog
            open={open}
            onClose={() => setOpen(false)}
            newsId="news-1"
            language="ru"
            initialData={initialData}
            onSuccess={onSuccess}
            onError={onError}
          />
        </>
      )
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page />
      </QueryClientProvider>
    )
    await user.click(button("edit news"))
    await user.type(field("title"), "!")
    await user.keyboard("{Escape}")

    await user.click(button("common:buttons.discardChanges"))

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() => expect(button("edit news")).toHaveFocus())
  })

  it("gives the focus back to the opener once a save lands that Escape could not stop", async () => {
    const user = userEvent.setup()
    const held = holdSave()
    function Page() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            edit news
          </button>
          <NewsDetailEditDialog
            open={open}
            onClose={() => setOpen(false)}
            newsId="news-1"
            language="ru"
            initialData={initialData}
            onSuccess={onSuccess}
            onError={onError}
          />
        </>
      )
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page />
      </QueryClientProvider>
    )
    await user.click(button("edit news"))
    await user.type(field("title"), "!")
    await user.click(button("common:buttons.save"))
    await user.keyboard("{Escape}")
    expect(question()).not.toBeInTheDocument()

    await act(async () => {
      held.finish()
    })

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(button("edit news")).toHaveFocus())
  })

  it("drops an open confirmation when closed from outside and shows none on reopen", async () => {
    const user = userEvent.setup()
    const { rerenderWithProps } = renderDialog()
    await user.type(field("title"), "!")
    await user.keyboard("{Escape}")
    expectDiscardPrompt()

    rerenderWithProps({ open: false })
    expect(question()).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    rerenderWithProps({ open: true })
    expect(question()).not.toBeInTheDocument()
    expect(field("title")).toHaveValue(initialData.title)

    await user.keyboard("{Escape}")
    expect(question()).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledOnce()
  })
})
