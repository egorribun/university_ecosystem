import type { ComponentProps } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, it, expect, vi } from "vitest"

const apiMocks = vi.hoisted(() => ({
  fetchNewsItem: vi.fn(),
  updateNews: vi.fn(() => Promise.resolve({ data: {} })),
  uploadNewsImage: vi.fn(() => Promise.resolve("")),
  logError: vi.fn(),
}))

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
  fetchNewsItem: apiMocks.fetchNewsItem,
  updateNews: apiMocks.updateNews,
  uploadNewsImage: apiMocks.uploadNewsImage,
}))
vi.mock("@/app/logger", () => ({ logError: apiMocks.logError }))

import { NewsDetailEditDialog } from "@/components/news/NewsDetailEditDialog"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { editConflictError } from "@/tests/helpers/editConflictError"

const initialData = {
  title: "Запуск новой кампусной экосистемы",
  content: "Единая платформа: расписание, новости, события и мессенджер.",
  title_en: "Launching the new campus ecosystem",
  content_en: "A unified platform for schedule, news, events, and messenger.",
  image_url: "https://picsum.photos/seed/news-detail-edit/800/400",
}

const baseProps = {
  open: true,
  onClose: vi.fn(),
  newsId: "news-1",
  language: "ru",
  initialData,
  onSuccess: vi.fn(),
  onError: vi.fn(),
}

function renderDialog(props: Partial<ComponentProps<typeof NewsDetailEditDialog>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <NewsDetailEditDialog {...baseProps} {...props} />
    </QueryClientProvider>
  )
  return { ...view, client }
}

describe("NewsDetailEditDialog", () => {
  it("renders the form prefilled from initialData when open", () => {
    renderDialog()
    expect(screen.getByText("news:dialogs.edit.title")).toBeInTheDocument()
    expect(screen.getByDisplayValue(initialData.title)).toBeInTheDocument()
    expect(screen.getByDisplayValue(initialData.title_en)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()
  })

  it("does not render the dialog body when closed", () => {
    renderDialog({ ...baseProps, open: false })
    expect(screen.queryByText("news:dialogs.edit.title")).not.toBeInTheDocument()
  })

  it("fires onClose when cancel is clicked", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderDialog({ ...baseProps, onClose })
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("disables save when the title is cleared", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.clear(screen.getByDisplayValue(initialData.title))
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
  })

  it("names the edit dialog from its visible title", () => {
    renderDialog()

    expect(screen.getByRole("dialog", { name: "news:dialogs.edit.title" })).toBeInTheDocument()
  })

  it("trims title and content before saving", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    apiMocks.updateNews.mockReset().mockResolvedValue({ data: {} })
    renderDialog({ onSuccess })

    const title = screen.getByDisplayValue(initialData.title)
    const content = screen.getByDisplayValue(initialData.content)
    await user.clear(title)
    await user.type(title, "  Trimmed Title  ")
    await user.clear(content)
    await user.type(content, "  Trimmed Content  ")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(apiMocks.updateNews).toHaveBeenCalledExactlyOnceWith(
      "news-1",
      {
        title: "Trimmed Title",
        content: "Trimmed Content",
        title_en: initialData.title_en,
        content_en: initialData.content_en,
        image_url: initialData.image_url,
      },
      undefined
    )
  })
})

describe("NewsDetailEditDialog - a text the server could not process", () => {
  it("says why the save failed", async () => {
    const user = userEvent.setup()
    const onError = vi.fn()
    apiMocks.updateNews.mockRejectedValueOnce(
      Object.assign(new Error("rejected"), {
        isAxiosError: true,
        response: { status: 400, data: { code: "text_processing_failed" } },
      })
    )
    renderDialog({ ...baseProps, onError })

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("news:notifications.textProcessingFailed")
    )
  })
})

describe("NewsDetailEditDialog - somebody else saved first", () => {
  const theirs = {
    id: "news-1",
    title: "Their title",
    content: "Their text",
    title_en: "Their title in English",
    content_en: initialData.content_en,
    image_url: initialData.image_url,
    version: "v2",
  }
  const save = () => screen.getByRole("button", { name: "common:buttons.save" })

  async function refuseSave(onSuccess = vi.fn(), onError = vi.fn()) {
    const user = userEvent.setup()
    apiMocks.updateNews.mockReset().mockResolvedValue({ data: {} })
    apiMocks.updateNews.mockRejectedValueOnce(editConflictError())
    apiMocks.fetchNewsItem.mockReset()
    apiMocks.fetchNewsItem.mockResolvedValue({ status: 200, data: theirs })
    renderDialog({
      ...baseProps,
      initialData: { ...initialData, version: "v1" },
      onSuccess,
      onError,
    })
    const title = screen.getByDisplayValue(initialData.title)
    await user.clear(title)
    await user.type(title, "My title")
    await user.click(save())
    await screen.findByRole("alert")
    return { user, title, onSuccess, onError }
  }

  it("keeps what was typed and waits for a choice", async () => {
    const { title, onError, onSuccess } = await refuseSave()

    expect(apiMocks.updateNews).toHaveBeenCalledExactlyOnceWith(
      "news-1",
      expect.objectContaining({ title: "My title" }),
      "v1"
    )
    expect(screen.getByRole("alert")).toHaveTextContent("editConflict.title")
    expect(title).toHaveValue("My title")
    expect(save()).toBeDisabled()
    expect(onError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("saves the typed field over the new version after showing it", async () => {
    const { user, onSuccess } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    expect(apiMocks.fetchNewsItem).toHaveBeenCalledExactlyOnceWith("news-1", { language: "ru" })
    expect(await screen.findByText("Their text")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(apiMocks.updateNews).toHaveBeenLastCalledWith(
      "news-1",
      {
        title: "My title",
        content: "Their text",
        title_en: "Their title in English",
        content_en: initialData.content_en,
        image_url: initialData.image_url,
      },
      "v2"
    )
  })

  it("reuses the uploaded image when saving anyway after a conflict", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const picture = new File([pngBytes], "mine.png", { type: "image/png" })
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mine")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      const user = userEvent.setup()
      const onSuccess = vi.fn()
      const onError = vi.fn()
      apiMocks.uploadNewsImage.mockReset().mockResolvedValue("https://example.test/mine.png")
      apiMocks.updateNews.mockReset().mockResolvedValue({ data: {} })
      apiMocks.updateNews.mockRejectedValueOnce(editConflictError())
      apiMocks.fetchNewsItem.mockReset().mockResolvedValue({
        status: 200,
        data: { ...theirs, image_url: "https://example.test/theirs.png" },
      })
      renderDialog({
        ...baseProps,
        initialData: { ...initialData, version: "v1" },
        onSuccess,
        onError,
      })

      const title = screen.getByDisplayValue(initialData.title)
      await user.clear(title)
      await user.type(title, "My title")
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(fileInput, picture)
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "common:buttons.changePhoto" })).toBeEnabled()
      )
      await user.click(save())
      await screen.findByRole("button", { name: "editConflict.show" })
      expect(apiMocks.uploadNewsImage).toHaveBeenCalledTimes(1)

      await user.click(screen.getByRole("button", { name: "editConflict.show" }))
      expect(await screen.findByText("Their text")).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      expect(onError).not.toHaveBeenCalled()
      expect(apiMocks.uploadNewsImage).toHaveBeenCalledTimes(1)
      expect(apiMocks.updateNews).toHaveBeenCalledTimes(2)
      expect(apiMocks.updateNews).toHaveBeenLastCalledWith(
        "news-1",
        {
          title: "My title",
          content: "Their text",
          title_en: "Their title in English",
          content_en: initialData.content_en,
          image_url: "https://example.test/mine.png",
        },
        "v2"
      )
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("takes the new version into the form when asked to", async () => {
    const { user, title } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))

    expect(screen.getByRole("status")).toHaveTextContent("editConflict.replaced")
    expect(title).toHaveValue("Their title")
    expect(screen.getByDisplayValue("Their text")).toBeInTheDocument()
    await user.click(save())
    await waitFor(() => expect(apiMocks.updateNews).toHaveBeenCalledTimes(2))
    expect(apiMocks.updateNews).toHaveBeenLastCalledWith(
      "news-1",
      expect.objectContaining({ title: "Their title" }),
      "v2"
    )
  })

  it("does not take a cached answer for the Russian source", async () => {
    const { user, title } = await refuseSave()
    apiMocks.fetchNewsItem.mockResolvedValue({ status: 304 })

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))

    expect(await screen.findByText("editConflict.loadFailed")).toBeInTheDocument()
    expect(title).toHaveValue("My title")
    expect(save()).toBeDisabled()
  })

  it("disables save anyway when blank and clears the conflict on another save failure", async () => {
    const { user, title, onError } = await refuseSave()
    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await screen.findByText("Their text")

    await user.clear(title)
    expect(screen.getByRole("button", { name: "editConflict.saveAnyway" })).toBeDisabled()
    await user.type(title, "My title")
    expect(screen.getByRole("button", { name: "editConflict.saveAnyway" })).toBeEnabled()

    apiMocks.updateNews.mockRejectedValueOnce(new Error("server error"))
    await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(onError).toHaveBeenCalledWith("news:notifications.savedError"))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
    await user.click(save())
    await waitFor(() => expect(apiMocks.updateNews).toHaveBeenCalledTimes(3))
    expect(apiMocks.updateNews).toHaveBeenLastCalledWith(
      "news-1",
      expect.objectContaining({ title: "My title" }),
      "v2"
    )
  })

  it("keeps a pristine conflict when initialData refreshes in the background", async () => {
    const user = userEvent.setup()
    apiMocks.updateNews.mockReset().mockRejectedValueOnce(editConflictError())
    const view = renderDialog({
      initialData: { ...initialData, version: "v1" },
    })
    await user.click(save())
    await screen.findByRole("button", { name: "editConflict.show" })

    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog
          {...baseProps}
          initialData={{ ...initialData, title: "Refreshed title", version: "v2" }}
        />
      </QueryClientProvider>
    )

    expect(screen.getByDisplayValue(initialData.title)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "editConflict.show" })).toBeInTheDocument()
    expect(save()).toBeDisabled()
  })

  it("reports a late edit conflict as a failed save once the form was opened again", async () => {
    const user = userEvent.setup()
    let rejectStaleSave: (error: unknown) => void = () => undefined
    let staleSave: Promise<{ data: Record<string, unknown> }> = Promise.resolve({ data: {} })
    apiMocks.updateNews.mockReset().mockImplementationOnce(() => {
      staleSave = new Promise((_resolve, reject) => {
        rejectStaleSave = reject
      })
      return staleSave
    })
    const onClose = vi.fn()
    const onError = vi.fn()
    const view = renderDialog({
      onClose,
      onError,
      initialData: { ...initialData, version: "v1" },
    })

    const title = screen.getByDisplayValue(initialData.title)
    await user.clear(title)
    await user.type(title, "My first draft")
    await user.click(save())
    await waitFor(() => expect(apiMocks.updateNews).toHaveBeenCalledOnce())

    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog
          {...baseProps}
          open={false}
          onClose={onClose}
          onError={onError}
          initialData={{ ...initialData, version: "v1" }}
        />
      </QueryClientProvider>
    )
    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog
          {...baseProps}
          open
          onClose={onClose}
          onError={onError}
          initialData={{ ...initialData, title: "Fresh title", version: "v2" }}
        />
      </QueryClientProvider>
    )

    await act(async () => {
      rejectStaleSave(editConflictError())
      await staleSave.catch(() => undefined)
      await Promise.resolve()
    })

    expect(screen.getByDisplayValue("Fresh title")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
    expect(onError).toHaveBeenCalledWith("news:notifications.savedError")
  })
})

describe("NewsDetailEditDialog - optional English fields", () => {
  it.each([
    ["empty", ""],
    ["whitespace-only", "   "],
  ])("sends null when title_en and content_en are %s", async (_label, value) => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    apiMocks.updateNews.mockReset().mockResolvedValue({ data: {} })
    renderDialog({ onSuccess })

    const titleEn = screen.getByLabelText("news:form.title_en")
    const contentEn = screen.getByLabelText("news:form.content_en")
    await user.clear(titleEn)
    await user.clear(contentEn)
    if (value) {
      await user.type(titleEn, value)
      await user.type(contentEn, value)
    }
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(apiMocks.updateNews).toHaveBeenCalledExactlyOnceWith(
      "news-1",
      {
        title: initialData.title,
        content: initialData.content,
        title_en: null,
        content_en: null,
        image_url: initialData.image_url,
      },
      undefined
    )
  })

  it("trims non-empty title_en and content_en before saving", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    apiMocks.updateNews.mockReset().mockResolvedValue({ data: {} })
    renderDialog({ onSuccess })

    const titleEn = screen.getByLabelText("news:form.title_en")
    const contentEn = screen.getByLabelText("news:form.content_en")
    await user.clear(titleEn)
    await user.type(titleEn, "  English title  ")
    await user.clear(contentEn)
    await user.type(contentEn, "  English body  ")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(apiMocks.updateNews).toHaveBeenCalledExactlyOnceWith(
      "news-1",
      {
        title: initialData.title,
        content: initialData.content,
        title_en: "English title",
        content_en: "English body",
        image_url: initialData.image_url,
      },
      undefined
    )
  })
})

describe("NewsDetailEditDialog - cache preservation after save", () => {
  const updatedResponse = {
    data: {
      id: "news-1",
      title: "Updated title",
      content: initialData.content,
      likes_count: 0,
      comments_count: 0,
      is_liked: false,
    },
  }

  it("keeps cached counters and like state when updating the cached news item", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    apiMocks.updateNews.mockReset().mockResolvedValue(updatedResponse)
    const view = renderDialog({ onSuccess })
    view.client.setQueryData(["news", "news-1", "ru"], {
      id: "news-1",
      title: initialData.title,
      content: initialData.content,
      likes_count: 12,
      comments_count: 5,
      is_liked: true,
    })

    const title = screen.getByDisplayValue(initialData.title)
    await user.clear(title)
    await user.type(title, "Updated title")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(view.client.getQueryData(["news", "news-1", "ru"])).toEqual(
      expect.objectContaining({
        title: "Updated title",
        likes_count: 12,
        comments_count: 5,
        is_liked: true,
      })
    )
  })

  it("stores the server response when the news item is not yet cached", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    apiMocks.updateNews.mockReset().mockResolvedValue(updatedResponse)
    const view = renderDialog({ onSuccess })
    expect(view.client.getQueryData(["news", "news-1", "ru"])).toBeUndefined()

    const title = screen.getByDisplayValue(initialData.title)
    await user.clear(title)
    await user.type(title, "Updated title")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(view.client.getQueryData(["news", "news-1", "ru"])).toEqual(
      expect.objectContaining({
        title: "Updated title",
        likes_count: 0,
        comments_count: 0,
        is_liked: false,
      })
    )
  })
})

describe("NewsDetailEditDialog - discarded saves and session changes", () => {
  const save = () => screen.getByRole("button", { name: "common:buttons.save" })

  it("reports a late failure of a save once the form was opened again", async () => {
    const user = userEvent.setup()
    let rejectStaleSave: (error: unknown) => void = () => undefined
    let staleSave: Promise<{ data: Record<string, unknown> }> = Promise.resolve({ data: {} })
    apiMocks.updateNews.mockReset().mockImplementationOnce(() => {
      staleSave = new Promise((_resolve, reject) => {
        rejectStaleSave = reject
      })
      return staleSave
    })
    const onClose = vi.fn()
    const onError = vi.fn()
    const view = renderDialog({
      onClose,
      onError,
      initialData: { ...initialData, version: "v1" },
    })

    const title = screen.getByDisplayValue(initialData.title)
    await user.clear(title)
    await user.type(title, "My first draft")
    await user.click(save())
    await waitFor(() => expect(apiMocks.updateNews).toHaveBeenCalledOnce())

    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog
          {...baseProps}
          open={false}
          onClose={onClose}
          onError={onError}
          initialData={{ ...initialData, version: "v1" }}
        />
      </QueryClientProvider>
    )
    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog
          {...baseProps}
          open
          onClose={onClose}
          onError={onError}
          initialData={{ ...initialData, title: "Fresh title", version: "v2" }}
        />
      </QueryClientProvider>
    )

    await act(async () => {
      rejectStaleSave(new Error("boom"))
      await staleSave.catch(() => undefined)
      await Promise.resolve()
    })

    expect(screen.getByRole("dialog", { name: "news:dialogs.edit.title" })).toBeInTheDocument()
    expect(screen.getByDisplayValue("Fresh title")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
    expect(onError).toHaveBeenCalledWith("news:notifications.savedError")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("does not update the cache or notify success when the session changes during save", async () => {
    const user = userEvent.setup()
    let resolveStaleSave: (value: { data: Record<string, unknown> }) => void = () => undefined
    let staleSave: Promise<{ data: Record<string, unknown> }> = Promise.resolve({ data: {} })
    apiMocks.updateNews.mockReset().mockImplementationOnce(() => {
      staleSave = new Promise((resolve) => {
        resolveStaleSave = resolve
      })
      return staleSave
    })
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const view = renderDialog({ onClose, onSuccess, onError })
    const cachedItem = {
      id: "news-1",
      title: initialData.title,
      content: initialData.content,
      likes_count: 12,
      comments_count: 5,
      is_liked: true,
    }
    view.client.setQueryData(["news", "news-1", "ru"], cachedItem)

    await user.click(save())
    await waitFor(() => expect(apiMocks.updateNews).toHaveBeenCalledOnce())

    invalidateSessionEpoch()

    await act(async () => {
      resolveStaleSave({
        data: {
          id: "news-1",
          title: "Updated after session change",
          content: initialData.content,
          likes_count: 0,
          comments_count: 0,
          is_liked: false,
        },
      })
      await staleSave
      await Promise.resolve()
    })

    expect(view.client.getQueryData(["news", "news-1", "ru"])).toEqual(cachedItem)
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("does not call updateNews when the session changes while uploading an image", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const picture = new File([pngBytes], "mine.png", { type: "image/png" })
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mine")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      const user = userEvent.setup()
      let resolveUpload: (url: string) => void = () => undefined
      let pendingUpload: Promise<string> = Promise.resolve("")
      apiMocks.uploadNewsImage.mockReset().mockImplementationOnce(() => {
        pendingUpload = new Promise((resolve) => {
          resolveUpload = resolve
        })
        return pendingUpload
      })
      apiMocks.updateNews.mockReset().mockResolvedValue({ data: {} })
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      const onError = vi.fn()
      renderDialog({ onClose, onSuccess, onError })

      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(fileInput, picture)
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "common:buttons.changePhoto" })).toBeEnabled()
      )
      await user.click(save())
      await waitFor(() => expect(apiMocks.uploadNewsImage).toHaveBeenCalledOnce())

      invalidateSessionEpoch()

      await act(async () => {
        resolveUpload("https://example.test/mine.png")
        await pendingUpload
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(apiMocks.updateNews).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })
})
