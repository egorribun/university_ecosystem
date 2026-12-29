type _MockedModuleType1 = typeof import("@/api/client")
import { expectImagePickerKeyboard } from "@/tests/helpers/imagePickerKeyboard"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ComponentProps } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const translationMocks = vi.hoisted(() => ({
  returnUndefined: false,
  namespaceCalls: [] as unknown[],
}))

const apiMocks = vi.hoisted(() => ({
  post: vi.fn(),
  patch: vi.fn(),
  logError: vi.fn(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: (namespaces: unknown) => {
    translationMocks.namespaceCalls.push(namespaces)
    return {
      t: (key: string) => (translationMocks.returnUndefined ? undefined : key),
      i18n: { language: "en", changeLanguage: () => Promise.resolve() },
    }
  },
}))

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

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const makeData = (overrides: Partial<NewsEditData> = {}): NewsEditData => ({
  title: "Открыт набор в студенческий совет",
  content: "Подавайте заявки до конца месяца.",
  title_en: "Student council applications are open",
  content_en: "Apply by the end of the month.",
  image_url: "https://picsum.photos/seed/news-edit/640/360",
  ...overrides,
})

const makeProps = (overrides: Partial<ComponentProps<typeof NewsCardEditDialog>> = {}) => ({
  id: "news-contract",
  open: true,
  onClose: vi.fn(),
  initialData: makeData(),
  onSuccess: vi.fn(),
  ...overrides,
})

describe("NewsCardEditDialog mutation contracts", () => {
  beforeEach(() => {
    translationMocks.returnUndefined = false
    translationMocks.namespaceCalls = []
    apiMocks.post.mockReset()
    apiMocks.patch.mockReset().mockResolvedValue({ data: {} })
    apiMocks.logError.mockReset()
  })

  it("opens the image picker by keyboard and pointer without submitting", async () => {
    const props = makeProps()
    render(<NewsCardEditDialog {...props} />)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()
    )

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    await expectImagePickerKeyboard(
      screen.getByRole("button", { name: "news:form.changePhoto" }),
      input,
      screen.getByLabelText("news:form.content_en"),
      screen.getByRole("button", { name: "common:buttons.cancel" })
    )

    expect(apiMocks.post).not.toHaveBeenCalled()
    expect(apiMocks.patch).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()
    expect(props.onSuccess).not.toHaveBeenCalled()
  })

  it("keeps the namespace, accessibility, field, and class contracts exact", async () => {
    const props = makeProps()
    await act(async () => {
      render(<NewsCardEditDialog {...props} />)
    })

    expect(translationMocks.namespaceCalls).toContainEqual(["news", "common"])

    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveAttribute("aria-modal", "true")
    expect(dialog).toHaveClass("sm:max-w-[32rem]", "h-dvh", "sm:h-auto")
    expect(screen.getByRole("heading", { name: "news:dialogs.edit.title" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.close" })).toBeInTheDocument()

    const form = document.getElementById("news-edit-form-news-contract")
    expect(form).toBeInTheDocument()
    expect(form).toHaveClass("space-y-4")

    const title = screen.getByLabelText(/^news:form\.title\*/)
    const content = screen.getByLabelText(/^news:form\.text\*/)
    const titleEn = screen.getByLabelText("news:form.title_en")
    const contentEn = screen.getByLabelText("news:form.content_en")
    expect(title).toHaveAttribute("id", "news-edit-title-news-contract")
    expect(content).toHaveAttribute("id", "news-edit-content-news-contract")
    expect(titleEn).toHaveAttribute("id", "news-edit-title-en-news-contract")
    expect(contentEn).toHaveAttribute("id", "news-edit-content-en-news-contract")
    expect(title).toHaveClass(
      "w-full",
      "rounded-lg",
      "border-border-subtle",
      "bg-surface",
      "focus:border-border-focus",
      "focus-ring-premium"
    )
    expect(content).toHaveClass("min-h-(--space-32)", "resize-y", "leading-relaxed")
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toHaveAttribute(
      "form",
      "news-edit-form-news-contract"
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    expect(fileInput).toHaveAttribute("accept", "image/jpeg,image/png,image/webp")
    expect(fileInput).toHaveAttribute("type", "file")
    expect(fileInput).toHaveValue("")
    expect(fileInput).toHaveAttribute("hidden")

    const image = screen.getByRole("img", { name: "news:alt.preview" })
    expect(image).toHaveClass(
      "h-20",
      "max-w-44",
      "rounded-lg",
      "border-border-subtle",
      "object-cover"
    )
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toHaveClass(
      "w-full",
      "sm:w-auto"
    )
  })

  it("resets all values for new data while open and normalizes optional translations", async () => {
    const props = makeProps()
    const view = render(<NewsCardEditDialog {...props} />)
    const user = userEvent.setup()
    const title = screen.getByLabelText(/^news:form\.title\*/)
    await user.clear(title)
    await user.type(title, "edited before rerender")

    view.rerender(
      <NewsCardEditDialog
        {...props}
        initialData={makeData({
          title: "Replacement title",
          content: "Replacement body",
          title_en: "",
          content_en: "",
          image_url: "",
        })}
      />
    )

    await waitFor(() => {
      expect(screen.getByDisplayValue("Replacement title")).toBeInTheDocument()
      expect(screen.getByDisplayValue("Replacement body")).toBeInTheDocument()
    })
    expect(screen.getByLabelText("news:form.title_en")).toHaveValue("")
    expect(screen.getByLabelText("news:form.content_en")).toHaveValue("")
    expect(screen.queryByRole("img")).not.toBeInTheDocument()
  })

  it("prefers the selected preview and ignores empty or null file selections", async () => {
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:contract-preview")
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let view: ReturnType<typeof render> | undefined
    try {
      view = render(<NewsCardEditDialog {...makeProps()} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })

      fireEvent.change(fileInput, { target: { files: [file] } })
      await waitFor(() => expect(createObjectURL).toHaveBeenCalledWith(file))
      await waitFor(() =>
        expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
          "src",
          "blob:contract-preview"
        )
      )

      fireEvent.change(fileInput, { target: { files: [] } })
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        "blob:contract-preview"
      )

      Object.defineProperty(fileInput, "files", { configurable: true, value: null })
      expect(collectWindowErrors(() => fireEvent.change(fileInput))).toEqual([])
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        "blob:contract-preview"
      )

      view.unmount()
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:contract-preview")
    } finally {
      try {
        view?.unmount()
      } finally {
        createObjectURL.mockRestore()
        revokeObjectURL.mockRestore()
      }
    }
  })

  it("marks every invalid field and the image control without adding error styles to valid fields", async () => {
    const user = userEvent.setup()
    render(<NewsCardEditDialog {...makeProps()} />)

    const title = screen.getByLabelText(/^news:form\.title\*/)
    const content = screen.getByLabelText(/^news:form\.text\*/)
    const titleEn = screen.getByLabelText("news:form.title_en")
    const contentEn = screen.getByLabelText("news:form.content_en")
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const photoButton = screen.getByRole("button", { name: "news:form.changePhoto" })

    expect(title).not.toHaveClass("border-error-text/50")
    expect(content).not.toHaveClass("border-error-text/50")
    expect(titleEn).not.toHaveClass("border-error-text/50")
    expect(contentEn).not.toHaveClass("border-error-text/50")
    expect(photoButton).toHaveClass("w-full", "sm:w-auto")
    expect(photoButton).not.toHaveClass("border-error-text/50", "text-error-text")

    await user.clear(title)
    await user.tab()
    await user.clear(content)
    await user.tab()
    fireEvent.change(titleEn, { target: { value: "x".repeat(513) } })
    fireEvent.blur(titleEn)
    fireEvent.change(contentEn, { target: { value: "x".repeat(50_001) } })
    fireEvent.blur(contentEn)
    fireEvent.change(fileInput, {
      target: { files: [new File(["not-image"], "notes.txt", { type: "text/plain" })] },
    })

    await waitFor(() => {
      expect(screen.getByText("news:form.validation.titleRequired")).toBeInTheDocument()
      expect(screen.getByText("news:form.validation.contentRequired")).toBeInTheDocument()
      expect(screen.getByText("news:form.validation.titleEnMaxLength")).toBeInTheDocument()
      expect(screen.getByText("news:form.validation.contentEnMaxLength")).toBeInTheDocument()
      expect(screen.getByText("news:form.validation.imageFormats")).toBeInTheDocument()
    })

    expect(title).toHaveClass("border-error-text/50")
    expect(content).toHaveClass("border-error-text/50")
    expect(titleEn).toHaveClass("border-error-text/50")
    expect(contentEn).toHaveClass("border-error-text/50")
    expect(photoButton).toHaveClass("border-error-text/50", "text-error-text")
    expect(screen.getByText("news:form.validation.titleRequired")).toHaveClass(
      "text-error-text",
      "text-xs",
      "mt-1",
      "font-medium"
    )
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
  })

  it("keeps upload and submit controls disabled/loading and sends the selected file", async () => {
    const user = userEvent.setup()
    let resolveUpload: (value: { data: { url: string } }) => void = () => undefined
    let resolvePatch: (value: { data: Record<string, never> }) => void = () => undefined
    apiMocks.post.mockImplementation(
      () =>
        new Promise<{ data: { url: string } }>((resolve) => {
          resolveUpload = resolve
        })
    )
    apiMocks.patch.mockImplementation(
      () =>
        new Promise<{ data: Record<string, never> }>((resolve) => {
          resolvePatch = resolve
        })
    )
    render(<NewsCardEditDialog {...makeProps()} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const photoButton = screen.getByRole("button", { name: "news:form.changePhoto" })
    const cancelButton = screen.getByRole("button", { name: "common:buttons.cancel" })
    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    expect(photoButton).not.toHaveAttribute("aria-disabled", "true")

    fireEvent.change(fileInput, { target: { files: [file] } })
    await user.click(saveButton)

    await waitFor(() => expect(screen.getByText("common:statuses.uploading")).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "common:statuses.uploading" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    // The upload is part of the save: closing waits for it, "Cancel upload" stops it.
    expect(cancelButton).toBeDisabled()
    expect(screen.getByRole("button", { name: "common:buttons.cancelUpload" })).toBeVisible()
    expect(saveButton).toBeEnabled()
    expect(saveButton).toHaveAttribute("aria-disabled", "true")
    expect(saveButton).toHaveAttribute("aria-busy", "true")

    resolveUpload({ data: { url: "https://example.test/uploaded.png" } })
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalled())

    const uploadCall = apiMocks.post.mock.calls[0]!
    expect(uploadCall[0]).toBe("/news/upload_image")
    expect(uploadCall[1]).toBeInstanceOf(FormData)
    expect((uploadCall[1] as FormData).get("file")).toBe(file)
    expect(screen.getByRole("button", { name: "news:form.changePhoto" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    expect(
      screen.queryByRole("button", { name: "common:buttons.cancelUpload" })
    ).not.toBeInTheDocument()
    expect(cancelButton).toBeDisabled()
    expect(saveButton).toBeEnabled()
    expect(saveButton).toHaveAttribute("aria-disabled", "true")
    expect(saveButton).toHaveAttribute("aria-busy", "true")

    resolvePatch({ data: {} })
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
  })

  it("renders empty translation fallbacks instead of leaking mutation text", async () => {
    translationMocks.returnUndefined = true
    await act(async () => {
      render(<NewsCardEditDialog {...makeProps()} />)
    })

    const requiredTitleLabel = document.querySelector<HTMLLabelElement>(
      'label[for="news-edit-title-news-contract"]'
    )!
    const requiredContentLabel = document.querySelector<HTMLLabelElement>(
      'label[for="news-edit-content-news-contract"]'
    )!
    const optionalTitleLabel = document.querySelector<HTMLLabelElement>(
      'label[for="news-edit-title-en-news-contract"]'
    )!
    const optionalContentLabel = document.querySelector<HTMLLabelElement>(
      'label[for="news-edit-content-en-news-contract"]'
    )!
    expect(requiredTitleLabel.textContent?.trim()).toBe("*")
    expect(requiredContentLabel.textContent?.trim()).toBe("*")
    expect(optionalTitleLabel.textContent?.trim()).toBe("")
    expect(optionalContentLabel.textContent?.trim()).toBe("")
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-label", "Close")
  })

  it("keeps the picked image for upload when the file picker is later dismissed", async () => {
    const user = userEvent.setup()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:kept")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    apiMocks.post.mockResolvedValue({ data: { url: "https://cdn.example.test/kept.png" } })
    render(<NewsCardEditDialog {...makeProps()} />)
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })

    fireEvent.change(fileInput, { target: { files: [file] } })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [] } })
    })
    const save = screen.getByRole("button", { name: "common:buttons.save" })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())
    expect(apiMocks.post).toHaveBeenCalledOnce()
    expect((apiMocks.post.mock.calls[0]![1] as FormData).get("file")).toBe(file)
    expect(apiMocks.patch).toHaveBeenCalledWith(
      "/news/news-contract",
      expect.objectContaining({ image_url: "https://cdn.example.test/kept.png" }),
      { headers: {} }
    )
    vi.restoreAllMocks()
  })

  it("drops a previously picked preview when the dialog is reopened", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stale-preview")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const props = makeProps()
    const view = render(<NewsCardEditDialog {...props} />)
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(fileInput, {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        "blob:stale-preview"
      )
    )

    view.rerender(<NewsCardEditDialog {...props} open={false} />)
    view.rerender(<NewsCardEditDialog {...props} open />)

    await waitFor(() =>
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        makeData().image_url
      )
    )
    vi.restoreAllMocks()
  })
})
