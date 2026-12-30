type FocusTrapModule = typeof import("focus-trap")
type ApiClientModule = typeof import("@/api/client")

import { useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const LABELS: Record<string, string> = {
  "news:dialogs.edit.title": "Edit article",
  "news:dialogs.edit.description": "Update the article details below.",
  "common:dialogs.unsavedChanges.title": "Unsaved changes",
  "common:dialogs.unsavedChanges.description": "Your edits have not been saved yet.",
  "news:form.title": "Title",
  "news:form.text": "Content",
  "news:form.title_en": "English title",
  "news:form.content_en": "English content",
  "news:form.changePhoto": "Change photo",
  "news:form.errors.uploadFailed": "Upload failed",
  "news:notifications.savedError": "Save failed",
  "news:alt.preview": "Preview",
  "common:buttons.save": "Save",
  "common:buttons.cancel": "Cancel",
  "common:buttons.close": "Close",
  "common:buttons.keepEditing": "Keep editing",
  "common:buttons.discardChanges": "Discard changes",
  "common:statuses.uploading": "Uploading",
}

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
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
        tabbableOptions: { displayCheck: "none" },
      }),
  }
})

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => LABELS[key] ?? key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

const apiMocks = vi.hoisted(() => ({
  post: vi.fn(),
  patch: vi.fn(),
  logError: vi.fn(),
}))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<ApiClientModule>()
  return {
    ...actual,
    default: {
      ...actual.default,
      post: apiMocks.post,
      patch: apiMocks.patch,
    },
  }
})

vi.mock("@/app/logger", () => ({
  logError: apiMocks.logError,
}))

import { NewsCardEditDialog, type NewsEditData } from "@/components/news/NewsCardEditDialog"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { deferred } from "@/tests/helpers/testHarness"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const INITIAL_DATA: NewsEditData = {
  title: "Campus Library Hours",
  content: "The campus library stays open late during finals.",
  title_en: "Student council applications are open",
  content_en: "Apply by the end of the month.",
  image_url: "https://example.test/existing.png",
}

function ControlledEditDialog({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open editor
      </button>
      <NewsCardEditDialog
        id="news-1"
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        initialData={INITIAL_DATA}
      />
    </>
  )
}

describe("NewsCardEditDialog lifecycle and containment", () => {
  beforeEach(() => {
    apiMocks.post.mockReset()
    apiMocks.patch.mockReset().mockResolvedValue({ data: {} })
    apiMocks.logError.mockReset()
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem("ecosystem.session.generation.v1")
    acceptBrowserSessionGeneration()
    vi.restoreAllMocks()
  })

  it("clears a previous submission error when the dialog reopens", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    apiMocks.patch.mockRejectedValueOnce(new Error("save failed"))

    const { rerender } = render(
      <NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />
    )

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Save failed")

    await act(async () => {
      rerender(
        <NewsCardEditDialog id="news-1" open={false} onClose={onClose} initialData={INITIAL_DATA} />
      )
    })
    await act(async () => {
      rerender(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />)
    })

    expect(await screen.findByRole("dialog", { name: "Edit article" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("restores non-empty translations, image preview, and clears errors when discarding edits", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://example.test/picked-image")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    apiMocks.post.mockRejectedValueOnce(new Error("upload failed"))

    render(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />)

    const titleEnInput = screen.getByLabelText("English title")
    const contentEnInput = screen.getByLabelText("English content")
    await user.clear(titleEnInput)
    await user.type(titleEnInput, "Draft English title")
    await user.clear(contentEnInput)
    await user.type(contentEnInput, "Draft English content")

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput!, {
      target: { files: [new File([PNG_BYTES], "picked.png", { type: "image/png" })] },
    })

    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
        "src",
        "blob:https://example.test/picked-image"
      )
    )

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Upload failed")

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.getByRole("dialog", { name: "Unsaved changes" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Discard changes" }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.getByLabelText("English title")).toHaveValue(INITIAL_DATA.title_en)
    expect(screen.getByLabelText("English content")).toHaveValue(INITIAL_DATA.content_en)
    expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
      "src",
      INITIAL_DATA.image_url
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("clears a prior submission error immediately when a retry submission starts", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const retryResponse = deferred<{ data: Record<string, never> }>()
    apiMocks.patch
      .mockRejectedValueOnce(new Error("first failure"))
      .mockImplementationOnce(() => retryResponse.promise)

    render(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />)

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Save failed")

    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(2))

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      retryResponse.resolve({ data: {} })
    })
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("disables all editable fields during an in-flight save and restores focus containment after Escape", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const patchResponse = deferred<{ data: Record<string, never> }>()
    apiMocks.patch.mockImplementationOnce(() => patchResponse.promise)

    render(<ControlledEditDialog onClose={onClose} />)

    const opener = screen.getByRole("button", { name: "Open editor" })
    await user.click(opener)

    const saveButton = await screen.findByRole("button", { name: "Save" })
    await user.click(saveButton)
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledOnce())

    expect(screen.getByLabelText(/^Title/)).toBeDisabled()
    expect(screen.getByLabelText(/^Content/)).toBeDisabled()
    expect(screen.getByLabelText("English title")).toBeDisabled()
    expect(screen.getByLabelText("English content")).toBeDisabled()

    await user.keyboard("{Escape}")

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog", { name: "Edit article" })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toHaveFocus())

    await act(async () => {
      patchResponse.resolve({ data: {} })
    })
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("aborts an in-flight upload and clears the uploading state when the session identity changes", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://example.test/session-upload")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let capturedSignal: AbortSignal | undefined
    const upload = deferred<{ data: { url: string } }>()
    apiMocks.post.mockImplementationOnce((_url, _body, config?: { signal?: AbortSignal }) => {
      capturedSignal = config?.signal
      return upload.promise
    })

    render(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput!, {
      target: { files: [new File([PNG_BYTES], "session.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
        "src",
        "blob:https://example.test/session-upload"
      )
    )

    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledOnce())
    expect(capturedSignal?.aborted).toBe(false)
    expect(screen.getByText("Uploading")).toBeInTheDocument()

    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })

    expect(capturedSignal?.aborted).toBe(true)
    await waitFor(() => expect(screen.queryByText("Uploading")).not.toBeInTheDocument())

    await act(async () => {
      upload.resolve({ data: { url: "https://example.test/stale.png" } })
      await Promise.resolve()
    })
    expect(apiMocks.patch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("aborts an in-flight upload and clears the uploading state when session validity flips via storage event", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://example.test/storage-upload")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let capturedSignal: AbortSignal | undefined
    const upload = deferred<{ data: { url: string } }>()
    apiMocks.post.mockImplementationOnce((_url, _body, config?: { signal?: AbortSignal }) => {
      capturedSignal = config?.signal
      return upload.promise
    })

    render(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput!, {
      target: { files: [new File([PNG_BYTES], "storage.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
        "src",
        "blob:https://example.test/storage-upload"
      )
    )

    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledOnce())
    expect(capturedSignal?.aborted).toBe(false)
    expect(screen.getByText("Uploading")).toBeInTheDocument()

    await act(async () => {
      localStorage.setItem("ecosystem.session.generation.v1", "not-json")
      window.dispatchEvent(new StorageEvent("storage", { key: "ecosystem.session.generation.v1" }))
      await Promise.resolve()
    })

    expect(capturedSignal?.aborted).toBe(true)
    await waitFor(() => expect(screen.queryByText("Uploading")).not.toBeInTheDocument())

    await act(async () => {
      upload.resolve({ data: { url: "https://example.test/stale-storage.png" } })
      await Promise.resolve()
    })
    expect(apiMocks.patch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("clears the uploading state when the dialog closes and reopens during an upload", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://example.test/close-upload")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let capturedSignal: AbortSignal | undefined
    const upload = deferred<{ data: { url: string } }>()
    apiMocks.post.mockImplementationOnce((_url, _body, config?: { signal?: AbortSignal }) => {
      capturedSignal = config?.signal
      return upload.promise
    })

    const { rerender } = render(
      <NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput!, {
      target: { files: [new File([PNG_BYTES], "close.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
        "src",
        "blob:https://example.test/close-upload"
      )
    )

    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledOnce())
    expect(capturedSignal?.aborted).toBe(false)
    expect(screen.getByText("Uploading")).toBeInTheDocument()

    await act(async () => {
      rerender(
        <NewsCardEditDialog id="news-1" open={false} onClose={onClose} initialData={INITIAL_DATA} />
      )
    })
    await act(async () => {
      rerender(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />)
    })

    expect(capturedSignal?.aborted).toBe(true)
    expect(screen.queryByText("Uploading")).not.toBeInTheDocument()
  })

  it("keeps the uploading state for a reopened upload when a previous upload settles in the same epoch", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:https://example.test/first-upload")
      .mockReturnValueOnce("blob:https://example.test/second-upload")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const firstUpload = deferred<{ data: { url: string } }>()
    const secondUpload = deferred<{ data: { url: string } }>()
    apiMocks.post
      .mockImplementationOnce(() => firstUpload.promise)
      .mockImplementationOnce(() => secondUpload.promise)

    const { rerender } = render(
      <NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />
    )

    const firstInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(firstInput).not.toBeNull()
    fireEvent.change(firstInput!, {
      target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
        "src",
        "blob:https://example.test/first-upload"
      )
    )
    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))

    await act(async () => {
      rerender(
        <NewsCardEditDialog id="news-1" open={false} onClose={onClose} initialData={INITIAL_DATA} />
      )
    })
    await act(async () => {
      rerender(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={INITIAL_DATA} />)
    })

    const secondInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(secondInput).not.toBeNull()
    fireEvent.change(secondInput!, {
      target: { files: [new File([PNG_BYTES], "second.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
        "src",
        "blob:https://example.test/second-upload"
      )
    )
    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(2))
    expect(screen.getByText("Uploading")).toBeInTheDocument()

    await act(async () => {
      firstUpload.resolve({ data: { url: "https://example.test/stale.png" } })
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.getByText("Uploading")).toBeInTheDocument()

    await act(async () => {
      secondUpload.resolve({ data: { url: "https://example.test/fresh.png" } })
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })
  })
})
