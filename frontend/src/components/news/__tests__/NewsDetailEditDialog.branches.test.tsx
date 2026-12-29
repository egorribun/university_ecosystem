type _MockedModuleType1 = typeof import("@/components/ui/Button")
import { createElement, type ElementType } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
const translationMock = vi.hoisted(() => ({ returnUndefined: false }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => (translationMock.returnUndefined ? undefined : key),
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

const buttonBoundary = vi.hoisted(() => ({ disabledSaveOnClick: null as unknown }))
vi.mock("@/components/ui/Button", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    Button: (props: ButtonProps<ElementType>) => {
      if (
        props.children === "common:buttons.save" &&
        props.disabled &&
        typeof props.onClick === "function"
      ) {
        buttonBoundary.disabledSaveOnClick = props.onClick
      }
      return createElement(actual.Button, props)
    },
  }
})
// Module-mock @/api/news directly so updateNews / uploadNewsImage never reach MSW.
const fetchNewsItem = vi.fn()
const updateNews = vi.fn((..._a: unknown[]) => Promise.resolve({ data: { id: "news-1" } }))
const uploadNewsImage = vi.fn((..._a: unknown[]) => Promise.resolve("https://cdn/uploaded.png"))
vi.mock("@/api/news", () => ({
  fetchNewsItem: (...a: unknown[]) => fetchNewsItem(...a),
  updateNews: (...a: unknown[]) => updateNews(...a),
  uploadNewsImage: (...a: unknown[]) => uploadNewsImage(...a),
}))

import type { ButtonProps } from "@/components/ui/Button"
import { NewsDetailEditDialog } from "@/components/news/NewsDetailEditDialog"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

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

function renderDialog(props = baseProps) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidateSpy = vi.spyOn(client, "invalidateQueries").mockResolvedValue(undefined)
  const setDataSpy = vi.spyOn(client, "setQueryData")
  const utils = render(
    <QueryClientProvider client={client}>
      <NewsDetailEditDialog {...props} />
    </QueryClientProvider>
  )
  return { ...utils, client, invalidateSpy, setDataSpy }
}

// The Dialog portals to document.body, so query the file input from the document.
function getFileInput(): HTMLInputElement {
  return document.querySelector('input[type="file"]') as HTMLInputElement
}

beforeEach(() => {
  fetchNewsItem.mockReset()
  buttonBoundary.disabledSaveOnClick = null
  // jsdom doesn't implement object URLs — stub them so handleImageChange / resetPreview work.
  globalThis.URL.createObjectURL = vi.fn(() => "blob:mock-preview")
  globalThis.URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  vi.clearAllMocks()
})

describe("NewsDetailEditDialog branches", () => {
  it("normalizes optional Russian-source fields before saving the English editor", async () => {
    fetchNewsItem.mockResolvedValueOnce({
      status: 200,
      data: {
        id: "news-1",
        title: "Исходный заголовок",
        content: "Исходный текст",
        title_en: null,
        content_en: null,
        image_url: null,
      },
    })
    const user = userEvent.setup()
    renderDialog({ ...baseProps, language: "en" })

    await waitFor(() =>
      expect(fetchNewsItem).toHaveBeenCalledWith(
        "news-1",
        expect.objectContaining({ language: "ru", signal: expect.any(AbortSignal) })
      )
    )
    await user.click(await screen.findByRole("button", { name: "common:buttons.save" }))

    await waitFor(() =>
      expect(updateNews).toHaveBeenCalledWith(
        "news-1",
        {
          title: "Исходный заголовок",
          content: "Исходный текст",
          title_en: null,
          content_en: null,
          image_url: null,
        },
        undefined
      )
    )
  })

  it("sends image_url as null instead of empty string when editing imageless Russian news", async () => {
    const user = userEvent.setup()
    renderDialog({
      ...baseProps,
      initialData: { ...initialData, image_url: "" },
    })

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() =>
      expect(updateNews).toHaveBeenCalledWith(
        "news-1",
        {
          title: initialData.title,
          content: initialData.content,
          title_en: initialData.title_en,
          content_en: initialData.content_en,
          image_url: null,
        },
        undefined
      )
    )
  })

  it("saves the Russian source, not the English display values, from the English editor", async () => {
    // Under language=en the API returns localized display values in the base fields.
    fetchNewsItem.mockResolvedValueOnce({
      status: 200,
      data: {
        id: "news-1",
        title: "Исходный заголовок",
        content: "Исходный текст",
        title_en: "English title",
        content_en: "English content",
        image_url: null,
      },
    })
    const user = userEvent.setup()
    renderDialog({
      ...baseProps,
      language: "en",
      initialData: {
        title: "Launching the new campus ecosystem",
        content: "A unified platform for schedule, news, events, and messenger.",
        title_en: "Launching the new campus ecosystem",
        content_en: "A unified platform for schedule, news, events, and messenger.",
        image_url: "",
      },
    })

    await user.click(await screen.findByRole("button", { name: "common:buttons.save" }))

    await waitFor(() =>
      expect(updateNews).toHaveBeenCalledWith(
        "news-1",
        expect.objectContaining({
          title: "Исходный заголовок",
          content: "Исходный текст",
          title_en: "English title",
          content_en: "English content",
        }),
        undefined
      )
    )
    expect(updateNews.mock.calls.at(-1)?.[1]).not.toMatchObject({
      title: "Launching the new campus ecosystem",
    })
  })

  it("keeps the English editor closed and saving disabled after source fetch rejection", async () => {
    fetchNewsItem.mockRejectedValueOnce(new Error("source unavailable"))
    renderDialog({ ...baseProps, language: "en" })

    expect(await screen.findByRole("alert")).toHaveTextContent("common:errors.generic")
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
    expect(updateNews).not.toHaveBeenCalled()
  })

  it("ignores a source-fetch rejection after switching away from the aborted English request", async () => {
    let rejectSource!: (reason?: unknown) => void
    fetchNewsItem.mockReturnValueOnce(
      new Promise<unknown>((_resolve, reject) => {
        rejectSource = reject
      })
    )
    const rendered = renderDialog({ ...baseProps, language: "en" })

    await waitFor(() =>
      expect(fetchNewsItem).toHaveBeenCalledWith(
        "news-1",
        expect.objectContaining({ language: "ru", signal: expect.any(AbortSignal) })
      )
    )
    const sourceSignal = fetchNewsItem.mock.calls[0]?.[1]?.signal as AbortSignal
    expect(sourceSignal).toBeInstanceOf(AbortSignal)

    rendered.rerender(
      <QueryClientProvider client={rendered.client}>
        <NewsDetailEditDialog {...baseProps} language="ru" />
      </QueryClientProvider>
    )

    expect(sourceSignal.aborted).toBe(true)
    expect(await screen.findByDisplayValue(initialData.title)).toHaveValue(initialData.title)

    await act(async () => {
      rejectSource(new Error("late source failure"))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByDisplayValue(initialData.title)).toHaveValue(initialData.title)
  })

  it("keeps the save callback guarded after the English source request fails", async () => {
    fetchNewsItem.mockRejectedValueOnce(new Error("source unavailable"))
    renderDialog({ ...baseProps, language: "en" })

    expect(await screen.findByRole("alert")).toHaveTextContent("common:errors.generic")
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
    const saveOnClick = buttonBoundary.disabledSaveOnClick
    if (typeof saveOnClick !== "function") {
      throw new Error("disabled Save callback was not captured")
    }

    await act(async () => {
      await saveOnClick()
    })

    expect(uploadNewsImage).not.toHaveBeenCalled()
    expect(updateNews).not.toHaveBeenCalled()
  })

  it("edits content / title_en / content_en fields (onChange lines 149, 163, 173)", async () => {
    const user = userEvent.setup()
    renderDialog()

    const content = screen.getByDisplayValue(initialData.content)
    await user.type(content, "!")
    expect((content as HTMLTextAreaElement).value).toBe(`${initialData.content}!`)

    const titleEn = screen.getByDisplayValue(initialData.title_en)
    await user.type(titleEn, "X")
    expect((titleEn as HTMLInputElement).value).toBe(`${initialData.title_en}X`)

    const contentEn = screen.getByDisplayValue(initialData.content_en)
    await user.type(contentEn, "Y")
    expect((contentEn as HTMLTextAreaElement).value).toBe(`${initialData.content_en}Y`)
  })

  it("uploads an image then resets the preview (handleImageChange 95-100 + resetPreview 81-84)", async () => {
    const user = userEvent.setup()
    renderDialog()
    const fileInput = getFileInput()
    const file = new File([PNG_BYTES], "photo.png", { type: "image/png" })

    await user.upload(fileInput, file)

    // createObjectURL drives the preview; the upload label flips to "changePhoto" (line 187 truthy)
    await waitFor(() => expect(globalThis.URL.createObjectURL).toHaveBeenCalledWith(file))
    expect(screen.getByText("common:buttons.changePhoto")).toBeInTheDocument()

    // Reset button only renders once previewUrl is set (cold-branch 207 truthy + lines 208-215)
    const resetBtn = screen.getByRole("button", { name: "common:buttons.reset" })
    await user.click(resetBtn)

    // resetPreview revokes the URL (lines 82-83) and clears the input
    expect(globalThis.URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-preview")
    expect(screen.queryByRole("button", { name: "common:buttons.reset" })).not.toBeInTheDocument()
    expect(fileInput.value).toBe("")
  })

  it("clears the selected image when the edited news item changes", async () => {
    const user = userEvent.setup()
    const { client, rerender } = renderDialog()
    const fileInput = getFileInput()

    await user.upload(fileInput, new File([PNG_BYTES], "photo.png", { type: "image/png" }))
    expect(await screen.findByText("common:buttons.changePhoto")).toBeInTheDocument()
    expect(fileInput.value).toBe("")

    rerender(
      <QueryClientProvider client={client}>
        <NewsDetailEditDialog {...baseProps} newsId="news-2" />
      </QueryClientProvider>
    )

    expect(getFileInput()).toBe(fileInput)
    expect(getFileInput().value).toBe("")
    expect(screen.getByText("common:buttons.uploadPhoto")).toBeInTheDocument()
  })

  it("revokes an existing preview when a SECOND image is chosen (line 97 truthy branch)", async () => {
    const user = userEvent.setup()
    ;(globalThis.URL.createObjectURL as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce("blob:mock-preview-1")
      .mockReturnValueOnce("blob:mock-preview-2")
    renderDialog()
    const fileInput = getFileInput()

    await user.upload(fileInput, new File([PNG_BYTES], "first.png", { type: "image/png" }))
    expect(await screen.findByText("common:buttons.changePhoto")).toBeInTheDocument()
    ;(globalThis.URL.revokeObjectURL as ReturnType<typeof vi.fn>).mockClear()

    await user.upload(fileInput, new File([PNG_BYTES], "second.png", { type: "image/png" }))
    await waitFor(() =>
      expect(globalThis.URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-preview-1")
    )
  })

  it("saves WITHOUT a new image — skips uploadNewsImage (handleSave 105-119, line 108 false)", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const { client, setDataSpy, invalidateSpy } = renderDialog({
      ...baseProps,
      onSuccess,
      onClose,
    })

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("news:notifications.updated"))
    expect(uploadNewsImage).not.toHaveBeenCalled()
    expect(updateNews).toHaveBeenCalledWith(
      "news-1",
      {
        title: initialData.title,
        content: initialData.content,
        title_en: initialData.title_en,
        content_en: initialData.content_en,
        image_url: initialData.image_url,
      },
      undefined
    )
    expect(setDataSpy).toHaveBeenCalledWith(["news", "news-1", "ru"], expect.any(Function))
    expect(client.getQueryData(["news", "news-1", "ru"])).toEqual({ id: "news-1" })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["news", "list"] })
    // handleSave → handleClose → onClose (line 119)
    expect(onClose).toHaveBeenCalled()
  })

  it("closes on the server's answer, not on the lists being fetched again", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const { invalidateSpy } = renderDialog({ ...baseProps, onSuccess, onClose })
    // A refetch pauses when the connection drops after the save, and never settles.
    invalidateSpy.mockReturnValue(new Promise(() => {}))

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(onSuccess).toHaveBeenCalledWith("news:notifications.updated")
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["news", "news-1"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["news", "list"] })
  })

  it("saves WITH a new image — uploads first (handleSave line 108 truthy)", async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    renderDialog({ ...baseProps, onSuccess })
    const fileInput = getFileInput()
    const file = new File([PNG_BYTES], "new.png", { type: "image/png" })

    await user.upload(fileInput, file)
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(uploadNewsImage).toHaveBeenCalledWith(file, expect.any(AbortSignal)))
    // finalImageUrl comes from the upload result, not initialData.image_url
    expect(updateNews).toHaveBeenCalledWith(
      "news-1",
      expect.objectContaining({ image_url: "https://cdn/uploaded.png" }),
      undefined
    )
    expect(onSuccess).toHaveBeenCalledWith("news:notifications.updated")
  })

  it("calls onError when updateNews rejects (handleSave catch 120-121)", async () => {
    const user = userEvent.setup()
    const onError = vi.fn()
    const onSuccess = vi.fn()
    updateNews.mockRejectedValueOnce(new Error("network"))
    renderDialog({ ...baseProps, onError, onSuccess })

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onError).toHaveBeenCalledWith("news:notifications.savedError"))
    expect(onSuccess).not.toHaveBeenCalled()
    // After a failed save the dialog stays open (handleClose not reached) → save button re-enabled
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()
  })

  it("finishes a pending save safely after the dialog is closed", async () => {
    let resolveUpdate!: (value: { data: { id: string } }) => void
    updateNews.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveUpdate = resolve
      })
    )
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const props = { ...baseProps, onClose, onSuccess, onError }
    const { client, rerender } = renderDialog(props)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(updateNews).toHaveBeenCalledOnce())
    // The person cannot close the form now; the page still can.
    rerender(
      <QueryClientProvider client={client}>
        <NewsDetailEditDialog {...props} open={false} />
      </QueryClientProvider>
    )

    await act(async () => resolveUpdate({ data: { id: "news-1" } }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("news:notifications.updated"))
    expect(onError).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("syncs editData from initialData when the dialog re-opens (effect line 69)", () => {
    const { rerender } = renderDialog({ ...baseProps, open: false })
    const nextData = { ...initialData, title: "Reopened title" }
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <NewsDetailEditDialog {...baseProps} open initialData={nextData} />
      </QueryClientProvider>
    )
    expect(screen.getByDisplayValue("Reopened title")).toBeInTheDocument()
  })

  it("revokes the preview URL on unmount when one exists (cleanup cold-branch line 75)", async () => {
    const user = userEvent.setup()
    const { unmount } = renderDialog()
    await user.upload(getFileInput(), new File([PNG_BYTES], "u.png", { type: "image/png" }))
    expect(await screen.findByText("common:buttons.changePhoto")).toBeInTheDocument()
    ;(globalThis.URL.revokeObjectURL as ReturnType<typeof vi.fn>).mockClear()

    unmount()
    expect(globalThis.URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-preview")
  })

  it("ignores an image change event with no file selected (line 96 early return)", () => {
    renderDialog()
    const fileInput = getFileInput()
    // The input has an empty FileList by default → handleImageChange returns early (no preview)
    fireEvent.change(fileInput)
    expect(globalThis.URL.createObjectURL).not.toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: "common:buttons.reset" })).not.toBeInTheDocument()
  })

  it("falls back to empty field labels when translations are unavailable", () => {
    translationMock.returnUndefined = true
    try {
      renderDialog()
      expect(screen.getByDisplayValue(initialData.title)).toBeInTheDocument()
      expect(screen.getByDisplayValue(initialData.content)).toBeInTheDocument()
      expect(screen.getByDisplayValue(initialData.title_en)).toBeInTheDocument()
      expect(screen.getByDisplayValue(initialData.content_en)).toBeInTheDocument()
    } finally {
      translationMock.returnUndefined = false
    }
  })
})
