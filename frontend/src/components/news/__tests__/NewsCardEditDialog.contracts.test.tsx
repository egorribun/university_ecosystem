type ApiClientModule = typeof import("@/api/client")
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { CanceledError, type AxiosResponse } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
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
vi.mock("@/app/logger", () => ({ logError: apiMocks.logError }))

import { NewsCardEditDialog, type NewsEditData } from "@/components/news/NewsCardEditDialog"
import { editConflictError } from "@/tests/helpers/editConflictError"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const initialData: NewsEditData = {
  title: "Initial title",
  content: "Initial content",
  title_en: "Initial title EN",
  content_en: "Initial content EN",
  image_url: "https://example.test/initial.png",
  version: "v1",
}

const theirs = {
  id: "news-1",
  title: "Their title",
  content: "Their content",
  title_en: "Their title EN",
  content_en: initialData.content_en,
  image_url: "https://example.test/theirs.png",
  version: "v2",
}

const getFileInput = () => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected file input to be rendered")
  return input
}

const abortableUpload = (onSignal: (signal: AbortSignal | undefined) => void) => {
  return (_url: string, _data: unknown, config?: { signal?: AbortSignal }) => {
    const signal = config?.signal
    onSignal(signal)
    return new Promise<AxiosResponse<{ url: string }>>((_resolve, reject) => {
      if (!signal) return
      signal.addEventListener("abort", () => reject(new CanceledError("canceled")), { once: true })
    })
  }
}

describe("NewsCardEditDialog contracts", () => {
  beforeEach(() => {
    apiMocks.post.mockReset()
    apiMocks.patch.mockReset().mockResolvedValue({ data: {} })
    apiMocks.fetchNewsItem.mockReset().mockResolvedValue({ status: 200, data: theirs })
    apiMocks.logError.mockReset()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:card-staged")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("clears conflict state and restores base image and version when reopened", async () => {
    const user = userEvent.setup()
    apiMocks.patch.mockRejectedValueOnce(editConflictError())
    const onClose = vi.fn()
    const { rerender } = render(
      <NewsCardEditDialog id="news-1" open onClose={onClose} initialData={initialData} />
    )

    const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })
    await waitFor(() => expect(saveButton()).toBeEnabled())
    await user.click(saveButton())
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))
    expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
      "src",
      theirs.image_url
    )

    rerender(
      <NewsCardEditDialog id="news-1" open={false} onClose={onClose} initialData={initialData} />
    )
    rerender(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={initialData} />)

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
      "src",
      initialData.image_url
    )

    await waitFor(() => expect(saveButton()).toBeEnabled())
    await user.click(saveButton())
    await waitFor(() =>
      expect(apiMocks.patch).toHaveBeenLastCalledWith(
        "/news/news-1",
        expect.objectContaining({ image_url: initialData.image_url }),
        { headers: { "If-Match": '"v1"' } }
      )
    )
  })

  it("dismisses an open discard confirmation when closed externally and reopened", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const { rerender } = render(
      <NewsCardEditDialog id="news-1" open onClose={onClose} initialData={initialData} />
    )

    await user.type(screen.getByDisplayValue(initialData.title), " draft")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()

    rerender(
      <NewsCardEditDialog id="news-1" open={false} onClose={onClose} initialData={initialData} />
    )
    rerender(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={initialData} />)

    expect(screen.queryByText("common:dialogs.unsavedChanges.description")).not.toBeInTheDocument()
    expect(screen.getByDisplayValue(initialData.title)).toBeInTheDocument()
  })

  it("aborts an in-flight upload when closed externally", async () => {
    const user = userEvent.setup()
    let capturedSignal: AbortSignal | undefined
    apiMocks.post.mockImplementationOnce(
      abortableUpload((signal) => {
        capturedSignal = signal
      })
    )
    const onClose = vi.fn()
    const { rerender } = render(
      <NewsCardEditDialog id="news-1" open onClose={onClose} initialData={initialData} />
    )

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledOnce())
    expect(capturedSignal?.aborted).toBe(false)

    rerender(
      <NewsCardEditDialog id="news-1" open={false} onClose={onClose} initialData={initialData} />
    )
    await waitFor(() => expect(capturedSignal?.aborted).toBe(true))
    expect(apiMocks.patch).not.toHaveBeenCalled()
  })

  it("aborts an in-flight upload on unmount", async () => {
    const user = userEvent.setup()
    let capturedSignal: AbortSignal | undefined
    apiMocks.post.mockImplementationOnce(
      abortableUpload((signal) => {
        capturedSignal = signal
      })
    )
    const { unmount } = render(
      <NewsCardEditDialog id="news-1" open onClose={vi.fn()} initialData={initialData} />
    )

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledOnce())
    expect(capturedSignal?.aborted).toBe(false)

    unmount()
    expect(capturedSignal?.aborted).toBe(true)
    expect(apiMocks.patch).not.toHaveBeenCalled()
  })

  it("resets conflict state and base image when discarding while remaining open", async () => {
    const user = userEvent.setup()
    apiMocks.patch.mockRejectedValueOnce(editConflictError())
    const onClose = vi.fn()
    render(<NewsCardEditDialog id="news-1" open onClose={onClose} initialData={initialData} />)

    const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })
    await waitFor(() => expect(saveButton()).toBeEnabled())
    await user.click(saveButton())
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))
    expect(screen.getByRole("status")).toHaveTextContent("editConflict.replaced")

    await user.type(screen.getByDisplayValue(theirs.title), " edited")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
      "src",
      initialData.image_url
    )

    await waitFor(() => expect(saveButton()).toBeEnabled())
    await user.click(saveButton())
    await waitFor(() =>
      expect(apiMocks.patch).toHaveBeenLastCalledWith(
        "/news/news-1",
        expect.objectContaining({ image_url: initialData.image_url }),
        { headers: { "If-Match": '"v1"' } }
      )
    )
  })

  it("clears a staged preview and marks only changed conflict fields on conflict", async () => {
    const user = userEvent.setup()
    apiMocks.post.mockResolvedValueOnce({ data: { url: "https://example.test/staged-upload.png" } })
    apiMocks.patch.mockRejectedValueOnce(editConflictError())
    render(<NewsCardEditDialog id="news-1" open onClose={vi.fn()} initialData={initialData} />)

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "staged.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
        "src",
        "blob:card-staged"
      )
    )

    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })
    await waitFor(() => expect(saveButton).toBeEnabled())
    await user.click(saveButton)
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    await screen.findByText("Their title")

    const terms = Array.from(document.querySelectorAll("dt"))
    const termFor = (label: string) => {
      const match = terms.find((node) => node.textContent?.includes(label))
      if (!match) throw new Error(`Missing conflict term for ${label}`)
      return match
    }
    expect(termFor("news:form.title")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.text")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.title_en")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.image")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.content_en")).not.toHaveTextContent("editConflict.changedMark")
    expect(screen.getByRole("img", { name: "editConflict.imageAlt" })).toHaveAttribute(
      "src",
      theirs.image_url
    )

    await user.click(screen.getByRole("button", { name: "editConflict.useLatest" }))

    expect(screen.getByRole("img", { name: "news:alt.preview" })).toHaveAttribute(
      "src",
      theirs.image_url
    )
  })
})
