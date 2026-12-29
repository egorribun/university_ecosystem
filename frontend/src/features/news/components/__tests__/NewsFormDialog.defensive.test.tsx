import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import i18n from "@/i18n/config"
import { createNews, uploadNewsImage } from "@/api/news"
import { NewsFormDialog } from "../NewsFormDialog"

vi.mock("@/api/news", () => ({
  createNews: vi.fn(),
  uploadNewsImage: vi.fn(),
}))

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const createNewsMock = vi.mocked(createNews)
const uploadNewsImageMock = vi.mocked(uploadNewsImage)

const renderDialog = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  return render(
    <QueryClientProvider client={queryClient}>
      <NewsFormDialog open onClose={vi.fn()} />
    </QueryClientProvider>
  )
}

describe("NewsFormDialog defensive errors", () => {
  it("uses the translated fallback for a raw non-Error rejection", async () => {
    createNewsMock.mockRejectedValueOnce(42)
    const user = userEvent.setup()
    renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Raw failure")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Content")
    await user.click(screen.getByRole("button", { name: /Publish/i }))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      i18n.t("news:notifications.savedError")
    )
  })

  it("handles a raw Axios response string", async () => {
    createNewsMock.mockRejectedValueOnce({
      isAxiosError: true,
      response: { data: "Raw server failure" },
    })
    const user = userEvent.setup()
    renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Raw Axios failure")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Content")
    await user.click(screen.getByRole("button", { name: /Publish/i }))

    expect(await screen.findByRole("alert")).toHaveTextContent("Raw server failure")
  })

  it("falls back when an Axios response object has no usable message", async () => {
    createNewsMock.mockRejectedValueOnce({
      isAxiosError: true,
      response: { data: { detail: 42, message: "   " } },
    })
    const user = userEvent.setup()
    renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Invalid Axios details")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Content")
    await user.click(screen.getByRole("button", { name: /Publish/i }))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      i18n.t("news:notifications.savedError")
    )
  })

  it("omits image_url when uploadNewsImage returns an empty string", async () => {
    uploadNewsImageMock.mockResolvedValueOnce("")
    createNewsMock.mockResolvedValueOnce({} as never)
    const user = userEvent.setup()
    renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "No URL")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Content")
    await user.upload(
      document.querySelector('input[type="file"]') as HTMLInputElement,
      new File([PNG_BYTES], "cover.png", { type: "image/png" })
    )
    await user.click(screen.getByRole("button", { name: /Publish/i }))

    await waitFor(() =>
      expect(createNewsMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: "No URL", content: "Content", image_url: undefined })
      )
    )
  })

  it("submits successfully and closes", async () => {
    createNewsMock.mockResolvedValueOnce({} as never)
    const onClose = vi.fn()
    const user = userEvent.setup()
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <NewsFormDialog open onClose={onClose} />
      </QueryClientProvider>
    )

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "No callback")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Content")
    await user.click(screen.getByRole("button", { name: /Publish/i }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("ignores a file-input change without a selected file", () => {
    renderDialog()
    const imageInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const uploadCallsBeforeChange = uploadNewsImageMock.mock.calls.length

    fireEvent.change(imageInput, { target: { files: [] } })

    expect(screen.queryByRole("img", { name: /new cover/i })).not.toBeInTheDocument()
    expect(uploadNewsImageMock).toHaveBeenCalledTimes(uploadCallsBeforeChange)
  })

  it("renders empty labels when translations are unavailable", () => {
    const translationSpy = vi.spyOn(i18n, "t").mockReturnValue(undefined as never)

    try {
      renderDialog()
      expect(screen.getByRole("dialog")).toBeInTheDocument()
    } finally {
      translationSpy.mockRestore()
    }
  })

  it("uses the hardcoded save fallback when its translation is unavailable", async () => {
    const translationSpy = vi.spyOn(i18n, "t").mockReturnValue(undefined as never)
    createNewsMock.mockRejectedValueOnce(42)
    const user = userEvent.setup()

    try {
      renderDialog()
      await user.type(document.getElementById("news-title") as HTMLInputElement, "Raw failure")
      await user.type(document.getElementById("news-content") as HTMLTextAreaElement, "Content")
      await user.click(document.querySelector('button[type="submit"]') as HTMLButtonElement)

      expect(await screen.findByRole("alert")).toHaveTextContent("Failed to save the news")
    } finally {
      translationSpy.mockRestore()
    }
  })
})
