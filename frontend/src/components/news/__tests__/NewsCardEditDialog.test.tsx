type _MockedModuleType1 = typeof import("@/api/client")
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, it, expect, vi } from "vitest"

const translationMocks = vi.hoisted(() => ({
  returnUndefined: false,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => (translationMocks.returnUndefined ? undefined : key),
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

const apiMocks = vi.hoisted(() => ({
  post: vi.fn(),
  patch: vi.fn(),
  logError: vi.fn(),
  fetchNewsItem: vi.fn(),
}))

vi.mock("@/api/news", () => ({ fetchNewsItem: apiMocks.fetchNewsItem }))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    default: {
      ...actual.default,
      post: apiMocks.post,
      patch: apiMocks.patch,
    },
  }
})
vi.mock("@/app/logger", () => ({ logError: apiMocks.logError }))

import { NewsCardEditDialog, type NewsEditData } from "@/components/news/NewsCardEditDialog"
import { editConflictError } from "@/tests/helpers/editConflictError"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const emptyJpeg = () => new File([], "empty.jpg", { type: "image/jpeg" })
const fakeHeicAsJpeg = () =>
  new File(
    [new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])],
    "photo.jpg",
    { type: "image/jpeg" }
  )

const initialData: NewsEditData = {
  title: "Открыт набор в студенческий совет",
  content: "Подавайте заявки до конца месяца.",
  title_en: "Student council applications are open",
  content_en: "Apply by the end of the month.",
  image_url: "https://picsum.photos/seed/news-edit/640/360",
}

const baseProps = {
  id: "news-1",
  open: true,
  onClose: vi.fn(),
  initialData,
  onSuccess: vi.fn(),
}

describe("NewsCardEditDialog", () => {
  beforeEach(() => {
    apiMocks.post.mockReset()
    apiMocks.patch.mockReset().mockResolvedValue({ data: {} })
    apiMocks.logError.mockReset()
  })

  it("renders the dialog with prefilled fields when open", async () => {
    await act(async () => {
      render(<NewsCardEditDialog {...baseProps} />)
    })
    expect(screen.getByText("news:dialogs.edit.title")).toBeInTheDocument()
    expect(screen.getByDisplayValue(initialData.title)).toBeInTheDocument()
    expect(screen.getByDisplayValue(initialData.content)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeInTheDocument()
  })

  it("provides an accessible description for the edit dialog", async () => {
    await act(async () => {
      render(<NewsCardEditDialog {...baseProps} />)
    })

    const dialog = screen.getByRole("dialog")
    const descriptionId = dialog.getAttribute("aria-describedby")
    expect(descriptionId).toBeTruthy()
    expect(document.getElementById(descriptionId!)).toHaveTextContent(
      "news:dialogs.edit.description"
    )
  })

  it("does not render the dialog body when closed", async () => {
    await act(async () => {
      render(<NewsCardEditDialog {...baseProps} open={false} />)
    })
    expect(screen.queryByText("news:dialogs.edit.title")).not.toBeInTheDocument()
  })

  it("renders the form without an image preview when no image is available", async () => {
    await act(async () => {
      render(<NewsCardEditDialog {...baseProps} initialData={{ ...initialData, image_url: "" }} />)
    })

    expect(screen.queryByRole("img")).not.toBeInTheDocument()
  })

  it("sends cleared English translations and absent image_url as null so the server accepts imageless edits", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <NewsCardEditDialog
        {...baseProps}
        onClose={onClose}
        onSuccess={undefined}
        initialData={{ ...initialData, title_en: "", content_en: "", image_url: "" }}
      />
    )

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => {
      expect(apiMocks.patch).toHaveBeenCalledWith(
        "/news/news-1",
        {
          title: initialData.title,
          content: initialData.content,
          title_en: null,
          content_en: null,
          image_url: null,
        },
        { headers: {} }
      )
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("keeps a filled English translation in the save payload", async () => {
    const user = userEvent.setup()
    render(
      <NewsCardEditDialog
        {...baseProps}
        initialData={{ ...initialData, title_en: "English title", content_en: "English body" }}
      />
    )

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => {
      expect(apiMocks.patch).toHaveBeenCalledWith(
        "/news/news-1",
        expect.objectContaining({ title_en: "English title", content_en: "English body" }),
        { headers: {} }
      )
    })
  })

  it("closes a clean edit directly without opening discard confirmation", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<NewsCardEditDialog {...baseProps} onClose={onClose} />)

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.queryByText("common:dialogs.unsavedChanges.description")).not.toBeInTheDocument()
  })

  it("confirms before discarding edited news from Cancel, Escape, or the backdrop", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<NewsCardEditDialog {...baseProps} onClose={onClose} />)
    const title = screen.getByLabelText(/^news:form\.title\*/)
    await user.type(title, " updated")

    await user.keyboard("{Escape}")
    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "common:buttons.keepEditing" }))
    expect(screen.getByLabelText(/^news:form\.title\*/)).toHaveValue(`${initialData.title} updated`)

    const backdrop = document.querySelector('[role="presentation"] > div[aria-hidden="true"]')
    if (!(backdrop instanceof HTMLElement)) throw new Error("Dialog backdrop not found")
    fireEvent.click(backdrop)
    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.keepEditing" }))

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.getByDisplayValue(initialData.title)).toBeInTheDocument()
  })

  it("restores empty optional translations when discarding a dirty edit", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const emptyTranslations = { ...initialData, title_en: "", content_en: "" }
    render(<NewsCardEditDialog {...baseProps} initialData={emptyTranslations} onClose={onClose} />)

    await user.type(screen.getByLabelText(/^news:form\.title\*/), " updated")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.getByLabelText("news:form.title_en")).toHaveValue("")
    expect(screen.getByLabelText("news:form.content_en")).toHaveValue("")
    expect(screen.getByLabelText(/^news:form\.title\*/)).toHaveValue(emptyTranslations.title)
  })

  it("shows validation feedback and keeps save disabled for empty required fields", async () => {
    const user = userEvent.setup()
    render(
      <NewsCardEditDialog {...baseProps} initialData={{ ...initialData, title: "", content: "" }} />
    )

    const title = screen.getByLabelText(/^news:form\.title\*/)
    await user.type(title, "x")
    await user.clear(title)
    await user.tab()

    await waitFor(() => {
      expect(screen.getByText("news:form.validation.titleRequired")).toBeInTheDocument()
    })
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
  })

  it("renders content and English-field validation states", async () => {
    const user = userEvent.setup()
    render(
      <NewsCardEditDialog
        {...baseProps}
        initialData={{ ...initialData, title: "", content: "", title_en: "", content_en: "" }}
      />
    )

    const content = screen.getByLabelText(/^news:form\.text\*/)
    await user.type(content, "x")
    await user.clear(content)
    await user.tab()

    await waitFor(() =>
      expect(screen.getByText("news:form.validation.contentRequired")).toBeInTheDocument()
    )

    const titleEn = screen.getByLabelText("news:form.title_en")
    fireEvent.change(titleEn, { target: { value: "x".repeat(513) } })
    fireEvent.blur(titleEn)

    const contentEn = screen.getByLabelText("news:form.content_en")
    fireEvent.change(contentEn, { target: { value: "x".repeat(50_001) } })
    fireEvent.blur(contentEn)

    await waitFor(() => {
      expect(screen.getByText("news:form.validation.titleEnMaxLength")).toBeInTheDocument()
      expect(screen.getByText("news:form.validation.contentEnMaxLength")).toBeInTheDocument()
    })
  })

  it("submits the edited fields and closes after a successful update", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    render(<NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />)

    const title = screen.getByLabelText(/^news:form\.title\*/)
    await user.clear(title)
    await user.type(title, "Updated title")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => {
      expect(apiMocks.patch).toHaveBeenCalledWith(
        "/news/news-1",
        {
          title: "Updated title",
          content: initialData.content,
          title_en: initialData.title_en,
          content_en: initialData.content_en,
          image_url: initialData.image_url,
        },
        { headers: {} }
      )
    })
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("saves existing news whose title and body exceed the old 100/3000 UI caps", async () => {
    const user = userEvent.setup()
    const longNews: NewsEditData = {
      ...initialData,
      title: "t".repeat(512),
      content: "c".repeat(3001),
      content_en: "e".repeat(50_000),
    }
    render(<NewsCardEditDialog {...baseProps} initialData={longNews} />)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => {
      expect(apiMocks.patch).toHaveBeenCalledWith(
        "/news/news-1",
        {
          title: longNews.title,
          content: longNews.content,
          title_en: longNews.title_en,
          content_en: longNews.content_en,
          image_url: longNews.image_url,
        },
        { headers: {} }
      )
    })
  })

  it("uploads a selected image, previews it, and revokes the previous preview", async () => {
    const user = userEvent.setup()
    const firstFile = new File([PNG_BYTES], "first.png", { type: "image/png" })
    const secondFile = new File([PNG_BYTES], "second.png", { type: "image/png" })
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    apiMocks.post.mockResolvedValue({ data: { url: "https://example.test/new-image.png" } })

    render(<NewsCardEditDialog {...baseProps} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [firstFile] } })
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledWith(firstFile))

    createObjectURL.mockReturnValue("blob:second")
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [secondFile] } })
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:first"))

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => {
      expect(apiMocks.post).toHaveBeenCalledWith(
        "/news/upload_image",
        expect.any(FormData),
        expect.objectContaining({ headers: { "Content-Type": "multipart/form-data" } })
      )
      expect(apiMocks.patch).toHaveBeenCalledWith(
        "/news/news-1",
        expect.objectContaining({ image_url: "https://example.test/new-image.png" }),
        { headers: {} }
      )
    })

    createObjectURL.mockRestore()
    revokeObjectURL.mockRestore()
  })

  it("ignores an image input change without a selected file", async () => {
    await act(async () => {
      render(<NewsCardEditDialog {...baseProps} />)
    })
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!

    fireEvent.change(fileInput, { target: { files: [] } })

    expect(apiMocks.post).not.toHaveBeenCalled()
  })

  it("shows the uploading state while an image upload is pending", async () => {
    const user = userEvent.setup()
    let resolveUpload: (value: { data: { url: string } }) => void = () => undefined
    apiMocks.post.mockImplementation(
      () =>
        new Promise<{ data: { url: string } }>((resolve) => {
          resolveUpload = resolve
        })
    )
    render(<NewsCardEditDialog {...baseProps} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    fireEvent.change(fileInput as HTMLInputElement, {
      target: { files: [new File([PNG_BYTES], "image.png", { type: "image/png" })] },
    })
    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })
    await user.click(saveButton)

    await waitFor(() => expect(screen.getByText("common:statuses.uploading")).toBeInTheDocument())
    expect(saveButton).toHaveFocus()
    expect(saveButton).toBeEnabled()
    expect(saveButton).toHaveAttribute("aria-disabled", "true")
    expect(saveButton).toHaveAttribute("aria-busy", "true")

    resolveUpload({ data: { url: "https://example.test/uploaded.png" } })
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalled())
  })

  it("shows the image validation error for an unsupported file type", async () => {
    const user = userEvent.setup()
    render(<NewsCardEditDialog {...baseProps} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    fireEvent.change(fileInput as HTMLInputElement, {
      target: { files: [new File(["not-an-image"], "notes.txt", { type: "text/plain" })] },
    })

    await waitFor(() => {
      expect(screen.getByText("news:form.validation.imageFormats")).toBeInTheDocument()
    })
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
  })

  it.each([
    ["an empty file", emptyJpeg, "common:errors.emptyFile"],
    ["a HEIC file renamed to .jpg", fakeHeicAsJpeg, "news:form.validation.imageFormats"],
  ])("shows the image validation error for %s", async (_name, createFile, message) => {
    const user = userEvent.setup()
    render(<NewsCardEditDialog {...baseProps} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [createFile()] } })

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
  })

  it("does not preview an invalid image file and keeps the existing cover image", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:invalid")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      render(<NewsCardEditDialog {...baseProps} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, {
        target: { files: [new File(["not-an-image"], "notes.txt", { type: "text/plain" })] },
      })

      expect(await screen.findByText("news:form.validation.imageFormats")).toBeInTheDocument()
      expect(createObjectURL).not.toHaveBeenCalled()
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        initialData.image_url
      )
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("revokes a valid preview URL and reverts to the existing cover when an invalid image is chosen", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:valid")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      render(<NewsCardEditDialog {...baseProps} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, {
        target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
      })

      await waitFor(() =>
        expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
          "src",
          "blob:valid"
        )
      )

      fireEvent.change(fileInput, {
        target: { files: [new File(["not-an-image"], "notes.txt", { type: "text/plain" })] },
      })

      expect(await screen.findByText("news:form.validation.imageFormats")).toBeInTheDocument()
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:valid")
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        initialData.image_url
      )
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("does not create a preview URL when unmounted before image validation settles", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:late")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const image = new File([PNG_BYTES], "slow.png", { type: "image/png" })
      vi.spyOn(image, "slice").mockReturnValue({
        arrayBuffer: () => pendingBuffer,
      } as Blob)

      const view = render(<NewsCardEditDialog {...baseProps} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, { target: { files: [image] } })
      view.unmount()

      await act(async () => {
        resolveBuffer(PNG_BYTES.buffer.slice(0))
        await pendingBuffer
        for (let i = 0; i < 10; i += 1) await Promise.resolve()
      })

      expect(createObjectURL).not.toHaveBeenCalled()
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("does not create a preview URL when closed before image validation settles", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:closed-late")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const image = new File([PNG_BYTES], "slow.png", { type: "image/png" })
      vi.spyOn(image, "slice").mockReturnValue({
        arrayBuffer: () => pendingBuffer,
      } as Blob)

      const view = render(<NewsCardEditDialog {...baseProps} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, { target: { files: [image] } })
      view.rerender(<NewsCardEditDialog {...baseProps} open={false} />)

      await act(async () => {
        resolveBuffer(PNG_BYTES.buffer.slice(0))
        await pendingBuffer
        for (let i = 0; i < 10; i += 1) await Promise.resolve()
      })

      expect(createObjectURL).not.toHaveBeenCalled()
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("keeps the previous preview URL alive until a replacement image passes validation", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const firstFile = new File([PNG_BYTES], "first.png", { type: "image/png" })
      const secondFile = new File([PNG_BYTES], "second.png", { type: "image/png" })
      vi.spyOn(secondFile, "slice").mockReturnValue({
        arrayBuffer: () => pendingBuffer,
      } as Blob)

      render(<NewsCardEditDialog {...baseProps} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, { target: { files: [firstFile] } })

      await waitFor(() =>
        expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
          "src",
          "blob:first"
        )
      )

      createObjectURL.mockReturnValue("blob:second")
      fireEvent.change(fileInput, { target: { files: [secondFile] } })

      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })
      expect(revokeObjectURL).not.toHaveBeenCalledWith("blob:first")
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        "blob:first"
      )

      resolveBuffer(PNG_BYTES.buffer.slice(0))

      await waitFor(() =>
        expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
          "src",
          "blob:second"
        )
      )
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:first")
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("logs API failures and still clears image-loading state after upload failure", async () => {
    const user = userEvent.setup()
    const uploadError = new Error("upload failed")
    apiMocks.post.mockRejectedValueOnce(uploadError)
    render(<NewsCardEditDialog {...baseProps} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    fireEvent.change(fileInput as HTMLInputElement, {
      target: { files: [new File([PNG_BYTES], "image.png", { type: "image/png" })] },
    })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(apiMocks.logError).toHaveBeenCalledWith(uploadError))
    expect(apiMocks.patch).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("news:form.errors.uploadFailed")
    expect(screen.getByText("news:form.changePhoto")).toBeInTheDocument()
  })

  it("says that the text could not be processed", async () => {
    const user = userEvent.setup()
    apiMocks.patch.mockRejectedValueOnce(
      Object.assign(new Error("rejected"), {
        isAxiosError: true,
        response: { status: 400, data: { code: "text_processing_failed" } },
      })
    )
    render(<NewsCardEditDialog {...baseProps} />)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "news:notifications.textProcessingFailed"
    )
  })

  it("logs patch failures without calling success or close callbacks", async () => {
    const user = userEvent.setup()
    const patchError = new Error("patch failed")
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    apiMocks.patch.mockRejectedValueOnce(patchError)
    render(<NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(apiMocks.logError).toHaveBeenCalledWith(patchError))
    expect(screen.getByRole("alert")).toHaveTextContent("news:notifications.savedError")
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("logs a post-save callback exception without losing the open editor", async () => {
    const user = userEvent.setup()
    const callbackError = new Error("refresh callback failed")
    const onClose = vi.fn()
    const onSuccess = vi.fn(() => {
      throw callbackError
    })
    render(<NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => {
      expect(apiMocks.patch).toHaveBeenCalledOnce()
      expect(apiMocks.logError).toHaveBeenCalledWith(callbackError)
    })
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("keeps the dialog and draft while a save is pending", async () => {
    const user = userEvent.setup()
    let resolvePatch: (value: { data: Record<string, never> }) => void = () => undefined
    apiMocks.patch.mockImplementationOnce(
      () =>
        new Promise<{ data: Record<string, never> }>((resolve) => {
          resolvePatch = resolve
        })
    )
    const onClose = vi.fn()
    render(<NewsCardEditDialog {...baseProps} onClose={onClose} />)

    const title = screen.getByLabelText(/^news:form\.title\*/)
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())
    expect(title).toBeDisabled()

    await user.keyboard("{Escape}")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      resolvePatch({ data: {} })
    })
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("falls back to empty labels when translations are unavailable", async () => {
    translationMocks.returnUndefined = true
    try {
      let view: ReturnType<typeof render> | undefined
      await act(async () => {
        view = render(<NewsCardEditDialog {...baseProps} />)
      })
      expect(screen.getByRole("dialog")).toBeInTheDocument()
      if (!view) throw new Error("Dialog failed to render")
      view.unmount()
    } finally {
      translationMocks.returnUndefined = false
    }
  })

  it("sends null after clearing populated English translations", async () => {
    const user = userEvent.setup()
    render(<NewsCardEditDialog {...baseProps} />)
    const titleEn = screen.getByLabelText("news:form.title_en")
    const contentEn = screen.getByLabelText("news:form.content_en")
    expect(titleEn).toHaveValue(initialData.title_en)
    expect(contentEn).toHaveValue(initialData.content_en)

    await user.clear(titleEn)
    await user.clear(contentEn)
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => {
      expect(apiMocks.patch).toHaveBeenCalledWith(
        "/news/news-1",
        {
          title: initialData.title,
          content: initialData.content,
          title_en: null,
          content_en: null,
          image_url: initialData.image_url,
        },
        { headers: {} }
      )
    })
    expect(apiMocks.patch).toHaveBeenCalledOnce()
  })
  it("ignores a second submit while the resolver waits for the image header check", async () => {
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const image = new File([PNG_BYTES], "slow.png", { type: "image/png" })
    vi.spyOn(image, "slice").mockReturnValue({
      arrayBuffer: () => pendingBuffer,
    } as Blob)
    apiMocks.post.mockResolvedValueOnce({ data: { url: "https://example.test/slow.png" } })
    const onClose = vi.fn()
    render(<NewsCardEditDialog {...baseProps} onClose={onClose} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(fileInput, { target: { files: [image] } })
    const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
    fireEvent.submit(form)
    fireEvent.submit(form)

    resolveBuffer(PNG_BYTES.buffer.slice(0))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(apiMocks.post).toHaveBeenCalledTimes(1)
    expect(apiMocks.patch).toHaveBeenCalledTimes(1)
  })

  it.each(["close", "unmount"] as const)(
    "ignores a pending image header check after %s",
    async (action) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const image = new File([PNG_BYTES], `${action}.png`, { type: "image/png" })
      vi.spyOn(image, "slice").mockReturnValue({
        arrayBuffer: () => pendingBuffer,
      } as Blob)
      apiMocks.post.mockResolvedValueOnce({ data: { url: "https://example.test/stale.png" } })
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      const view = render(
        <NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />
      )

      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, { target: { files: [image] } })
      const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
      fireEvent.submit(form)

      if (action === "close") {
        view.rerender(
          <NewsCardEditDialog {...baseProps} open={false} onClose={onClose} onSuccess={onSuccess} />
        )
      } else {
        view.unmount()
      }

      await act(async () => {
        resolveBuffer(PNG_BYTES.buffer.slice(0))
        await pendingBuffer
        for (let i = 0; i < 10; i += 1) await Promise.resolve()
      })

      expect(apiMocks.post).not.toHaveBeenCalled()
      expect(apiMocks.patch).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    }
  )

  it.each(["close", "unmount"] as const)(
    "ignores a pending save completion after %s",
    async (action) => {
      let resolvePatch!: (value: { data: Record<string, never> }) => void
      apiMocks.patch.mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, never> }>((resolve) => {
            resolvePatch = resolve
          })
      )
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      const view = render(
        <NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />
      )

      const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
      fireEvent.submit(form)
      await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())

      if (action === "close") {
        view.rerender(
          <NewsCardEditDialog {...baseProps} open={false} onClose={onClose} onSuccess={onSuccess} />
        )
      } else {
        view.unmount()
      }

      await act(async () => {
        resolvePatch({ data: {} })
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(onSuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    }
  )

  it.each(["close", "unmount"] as const)(
    "ignores a pending save error after %s",
    async (action) => {
      let rejectPatch!: (reason?: unknown) => void
      apiMocks.patch.mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, never> }>((_resolve, reject) => {
            rejectPatch = reject
          })
      )
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      const view = render(
        <NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />
      )

      const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
      fireEvent.submit(form)
      await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())

      if (action === "close") {
        view.rerender(
          <NewsCardEditDialog {...baseProps} open={false} onClose={onClose} onSuccess={onSuccess} />
        )
        view.rerender(
          <NewsCardEditDialog {...baseProps} open={true} onClose={onClose} onSuccess={onSuccess} />
        )
      } else {
        view.unmount()
      }

      await act(async () => {
        rejectPatch(new Error("save failed"))
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(apiMocks.logError).not.toHaveBeenCalled()
      if (action === "close") {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      }
    }
  )

  it("ignores a pending edit conflict response after close and reopen", async () => {
    let rejectPatch!: (reason?: unknown) => void
    apiMocks.patch.mockImplementationOnce(
      () =>
        new Promise<{ data: Record<string, never> }>((_resolve, reject) => {
          rejectPatch = reject
        })
    )
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const view = render(
      <NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />
    )

    const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
    fireEvent.submit(form)
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())

    view.rerender(
      <NewsCardEditDialog {...baseProps} open={false} onClose={onClose} onSuccess={onSuccess} />
    )
    view.rerender(
      <NewsCardEditDialog {...baseProps} open={true} onClose={onClose} onSuccess={onSuccess} />
    )

    await act(async () => {
      rejectPatch(editConflictError())
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(apiMocks.logError).not.toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: "editConflict.show" })).not.toBeInTheDocument()
  })

  it("ignores a pending image upload completion after close without starting a save", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stale-upload")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      let resolvePost!: (value: { data: { url: string } }) => void
      apiMocks.post.mockImplementationOnce(
        () =>
          new Promise<{ data: { url: string } }>((resolve) => {
            resolvePost = resolve
          })
      )
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      const view = render(
        <NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />
      )

      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, {
        target: { files: [new File([PNG_BYTES], "stale.png", { type: "image/png" })] },
      })
      const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
      fireEvent.submit(form)
      await waitFor(() => expect(apiMocks.post).toHaveBeenCalledOnce())

      view.rerender(
        <NewsCardEditDialog {...baseProps} open={false} onClose={onClose} onSuccess={onSuccess} />
      )

      await act(async () => {
        resolvePost({ data: { url: "https://example.test/stale.png" } })
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(apiMocks.patch).not.toHaveBeenCalled()
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("ignores a pending upload failure after close without clearing a reopened upload", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:upload-error")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      let rejectFirst!: (reason?: unknown) => void
      let resolveSecond!: (value: { data: { url: string } }) => void
      const firstUpload = new Promise<{ data: { url: string } }>((_resolve, reject) => {
        rejectFirst = reject
      })
      const secondUpload = new Promise<{ data: { url: string } }>((resolve) => {
        resolveSecond = resolve
      })
      apiMocks.post
        .mockImplementationOnce(() => firstUpload)
        .mockImplementationOnce(() => secondUpload)
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      const view = render(
        <NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />
      )

      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(fileInput, {
        target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
      })
      const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
      fireEvent.submit(form)
      await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))

      rejectFirst(new Error("upload failed"))
      await Promise.resolve()
      act(() => {
        view.rerender(
          <NewsCardEditDialog {...baseProps} open={false} onClose={onClose} onSuccess={onSuccess} />
        )
      })
      view.rerender(
        <NewsCardEditDialog {...baseProps} open={true} onClose={onClose} onSuccess={onSuccess} />
      )

      const reopenedFileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(reopenedFileInput, {
        target: { files: [new File([PNG_BYTES], "second.png", { type: "image/png" })] },
      })
      const reopenedForm = document.getElementById("news-edit-form-news-1") as HTMLFormElement
      fireEvent.submit(reopenedForm)
      await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(2))

      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(apiMocks.logError).not.toHaveBeenCalled()
      expect(apiMocks.patch).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(
        screen.getByRole("button", { name: "common:buttons.cancelUpload" })
      ).toBeInTheDocument()

      await act(async () => {
        resolveSecond({ data: { url: "https://example.test/second.png" } })
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })
      await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it.each(["resolve", "reject"] as const)(
    "ignores a pending save %s after the session epoch changes",
    async (outcome) => {
      let resolvePatch!: (value: { data: Record<string, never> }) => void
      let rejectPatch!: (reason?: unknown) => void
      apiMocks.patch.mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, never> }>((resolve, reject) => {
            resolvePatch = resolve
            rejectPatch = reject
          })
      )
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      render(<NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />)

      const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
      fireEvent.submit(form)
      await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())

      act(() => {
        invalidateSessionEpoch()
      })

      await act(async () => {
        if (outcome === "resolve") {
          resolvePatch({ data: {} })
        } else {
          rejectPatch(new Error("save failed"))
        }
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(onSuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(apiMocks.logError).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it.each(["resolve", "reject"] as const)(
    "ignores a pending image upload %s after the session epoch changes",
    async (outcome) => {
      const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stale-epoch")
      const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
      try {
        let resolvePost!: (value: { data: { url: string } }) => void
        let rejectPost!: (reason?: unknown) => void
        apiMocks.post.mockImplementationOnce(
          () =>
            new Promise<{ data: { url: string } }>((resolve, reject) => {
              resolvePost = resolve
              rejectPost = reject
            })
        )
        const onClose = vi.fn()
        const onSuccess = vi.fn()
        render(<NewsCardEditDialog {...baseProps} onClose={onClose} onSuccess={onSuccess} />)

        const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
        fireEvent.change(fileInput, {
          target: { files: [new File([PNG_BYTES], "epoch.png", { type: "image/png" })] },
        })
        const form = document.getElementById("news-edit-form-news-1") as HTMLFormElement
        fireEvent.submit(form)
        await waitFor(() => expect(apiMocks.post).toHaveBeenCalledOnce())

        act(() => {
          invalidateSessionEpoch()
        })

        await act(async () => {
          if (outcome === "resolve") {
            resolvePost({ data: { url: "https://example.test/epoch.png" } })
          } else {
            rejectPost(new Error("upload failed"))
          }
          for (let i = 0; i < 6; i += 1) await Promise.resolve()
        })

        expect(apiMocks.patch).not.toHaveBeenCalled()
        expect(onSuccess).not.toHaveBeenCalled()
        expect(onClose).not.toHaveBeenCalled()
        expect(apiMocks.logError).not.toHaveBeenCalled()
        expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      } finally {
        createObjectURL.mockRestore()
        revokeObjectURL.mockRestore()
      }
    }
  )
})

describe("NewsCardEditDialog - somebody else saved first", () => {
  const theirs = {
    id: "news-1",
    title: "Their title",
    content: "Their text",
    title_en: null,
    content_en: null,
    image_url: null,
    version: "v2",
  }
  const myTitle = "My title"
  const save = () => screen.getByRole("button", { name: "common:buttons.save" })

  beforeEach(() => {
    apiMocks.post.mockReset().mockResolvedValue({ data: { url: "https://example.test/mine.png" } })
    apiMocks.patch.mockReset().mockResolvedValue({ data: {} })
    apiMocks.patch.mockRejectedValueOnce(editConflictError())
    apiMocks.fetchNewsItem.mockReset().mockResolvedValue({ status: 200, data: theirs })
    apiMocks.logError.mockReset()
  })

  async function refuseSave(beforeSave?: (user: ReturnType<typeof userEvent.setup>) => unknown) {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    render(
      <NewsCardEditDialog
        {...baseProps}
        initialData={{ ...initialData, version: "v1" }}
        onClose={onClose}
        onSuccess={onSuccess}
      />
    )
    const title = screen.getByDisplayValue(initialData.title)
    await user.clear(title)
    await user.type(title, myTitle)
    await beforeSave?.(user)
    await waitFor(() => expect(save()).toBeEnabled())
    await user.click(save())
    await screen.findByRole("button", { name: "editConflict.show" })
    return { user, title, onClose, onSuccess }
  }

  const form = () => document.getElementById("news-edit-form-news-1") as HTMLFormElement

  it("sends the version it opened with and keeps the typed text", async () => {
    const { title, onClose, onSuccess } = await refuseSave()

    expect(apiMocks.patch).toHaveBeenCalledExactlyOnceWith(
      "/news/news-1",
      expect.objectContaining({ title: myTitle }),
      { headers: { "If-Match": '"v1"' } }
    )
    expect(title).toHaveValue(myTitle)
    expect(save()).toBeDisabled()
    expect(screen.queryByText("news:notifications.savedError")).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()

    // A submit that does not come from the button must not save either.
    await act(async () => {
      fireEvent.submit(form())
    })
    expect(apiMocks.patch).toHaveBeenCalledOnce()
  })

  it("saves the typed fields over the new version and takes the rest from it", async () => {
    const { user, onClose, onSuccess } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    expect(apiMocks.fetchNewsItem).toHaveBeenCalledExactlyOnceWith("news-1", { language: "ru" })
    await user.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(onClose).toHaveBeenCalledOnce()
    expect(apiMocks.patch).toHaveBeenLastCalledWith(
      "/news/news-1",
      {
        title: myTitle,
        content: "Their text",
        title_en: null,
        content_en: null,
        image_url: null,
      },
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("uploads the chosen picture again for the second save", async () => {
    const picture = new File([PNG_BYTES], "mine.png", { type: "image/png" })
    const { user } = await refuseSave((events) =>
      events.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, picture)
    )

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(2))
    expect(apiMocks.patch).toHaveBeenLastCalledWith(
      "/news/news-1",
      expect.objectContaining({ image_url: "https://example.test/mine.png" }),
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("reuses the uploaded picture when saving anyway after a conflict", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mine")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      const picture = new File([PNG_BYTES], "mine.png", { type: "image/png" })
      const { user, onClose, onSuccess } = await refuseSave((events) =>
        events.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, picture)
      )

      await user.click(screen.getByRole("button", { name: "editConflict.show" }))
      await user.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      expect(onClose).toHaveBeenCalledOnce()
      expect(apiMocks.post).toHaveBeenCalledTimes(1)
      expect(apiMocks.patch).toHaveBeenCalledTimes(2)
      expect(apiMocks.patch).toHaveBeenLastCalledWith(
        "/news/news-1",
        expect.objectContaining({ image_url: "https://example.test/mine.png" }),
        { headers: { "If-Match": '"v2"' } }
      )
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it("replaces the form with the new version when asked to", async () => {
    const { user, title } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))

    expect(title).toHaveValue("Their title")
    expect(screen.getByDisplayValue("Their text")).toBeInTheDocument()
    expect(screen.queryByRole("img", { name: "news:alt.preview" })).not.toBeInTheDocument()
    await waitFor(() => expect(save()).toBeEnabled())
    await user.click(save())
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(2))
    expect(apiMocks.patch).toHaveBeenLastCalledWith(
      "/news/news-1",
      expect.objectContaining({ title: "Their title", image_url: null }),
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("does not take a cached answer for the Russian source", async () => {
    apiMocks.fetchNewsItem.mockResolvedValue({ status: 304 })
    const { user, title } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))

    expect(await screen.findByText("editConflict.loadFailed")).toBeInTheDocument()
    expect(title).toHaveValue(myTitle)
  })

  it("disables save anyway when invalid and clears the conflict on another save failure", async () => {
    apiMocks.fetchNewsItem.mockResolvedValue({
      status: 200,
      data: {
        ...theirs,
        title_en: "Their English title",
        content_en: "Their English body",
        image_url: "https://example.test/theirs.png",
      },
    })
    const { user, title } = await refuseSave()
    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    expect(await screen.findByText("Their English title")).toBeInTheDocument()

    await user.clear(title)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "editConflict.saveAnyway" })).toBeDisabled()
    )
    await user.type(title, myTitle)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "editConflict.saveAnyway" })).toBeEnabled()
    )

    apiMocks.patch.mockRejectedValueOnce(new Error("server error"))
    await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

    expect(await screen.findByText("news:notifications.savedError")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "editConflict.saveAnyway" })
    ).not.toBeInTheDocument()
    await waitFor(() => expect(save()).toBeEnabled())
    await user.click(save())
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(3))
    expect(apiMocks.patch).toHaveBeenLastCalledWith(
      "/news/news-1",
      expect.objectContaining({ title: myTitle }),
      { headers: { "If-Match": '"v2"' } }
    )
  })
})
