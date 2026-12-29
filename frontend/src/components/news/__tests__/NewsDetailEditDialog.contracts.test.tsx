import type { ComponentProps } from "react"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const apiMocks = vi.hoisted(() => ({
  fetchNewsItem: vi.fn(),
  updateNews: vi.fn(() => Promise.resolve({ data: {} })),
  uploadNewsImage: vi.fn(() => Promise.resolve("https://example.test/uploaded.png")),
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

import { NewsDetailEditDialog } from "@/components/news/NewsDetailEditDialog"
import { editConflictError } from "@/tests/helpers/editConflictError"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const BAD_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18])

const initialData = {
  title: "Initial title",
  content: "Initial content",
  title_en: "Initial title EN",
  content_en: "Initial content EN",
  image_url: "https://example.test/init.png",
  version: "v1",
}

const makeDeferredFile = (name: string) => {
  let resolveBuffer!: (buffer: ArrayBuffer) => void
  const pending = new Promise<ArrayBuffer>((resolve) => {
    resolveBuffer = resolve
  })
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
  return { file, resolveBuffer }
}

const getFileInput = () => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected file input to be rendered")
  return input
}

const makeProps = (
  overrides: Partial<ComponentProps<typeof NewsDetailEditDialog>> = {}
): ComponentProps<typeof NewsDetailEditDialog> => ({
  open: true,
  onClose: vi.fn(),
  newsId: "news-1",
  language: "ru",
  initialData,
  onSuccess: vi.fn(),
  onError: vi.fn(),
  ...overrides,
})

function renderDialog(overrides: Partial<ComponentProps<typeof NewsDetailEditDialog>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <NewsDetailEditDialog {...makeProps(overrides)} />
    </QueryClientProvider>
  )
  return { ...view, client }
}

describe("NewsDetailEditDialog contracts", () => {
  beforeEach(() => {
    apiMocks.fetchNewsItem.mockReset()
    apiMocks.updateNews.mockReset().mockResolvedValue({ data: {} })
    apiMocks.uploadNewsImage.mockReset().mockResolvedValue("https://example.test/uploaded.png")
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:staged")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("clears an image refusal alert on reset and on close-reopen", async () => {
    const user = userEvent.setup()
    const view = renderDialog()

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "valid.png", { type: "image/png" })] },
    })
    await screen.findByRole("button", { name: "common:buttons.reset" })

    fireEvent.change(getFileInput(), {
      target: { files: [new File(["gif"], "bad.gif", { type: "image/gif" })] },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("news:form.validation.imageFormats")

    await user.click(screen.getByRole("button", { name: "common:buttons.reset" }))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.uploadPhoto" })).toBeInTheDocument()

    fireEvent.change(getFileInput(), {
      target: { files: [new File(["gif"], "bad2.gif", { type: "image/gif" })] },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("news:form.validation.imageFormats")

    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog {...makeProps({ open: false })} />
      </QueryClientProvider>
    )
    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog {...makeProps({ open: true })} />
      </QueryClientProvider>
    )

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    view.client.clear()
  })

  it("ignores stale image checks after reopen and after reset", async () => {
    const user = userEvent.setup()
    const staleReopen = makeDeferredFile("stale-reopen.png")
    const view = renderDialog()

    fireEvent.change(getFileInput(), { target: { files: [staleReopen.file] } })
    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog {...makeProps({ open: false })} />
      </QueryClientProvider>
    )
    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog {...makeProps({ open: true })} />
      </QueryClientProvider>
    )

    await act(async () => {
      staleReopen.resolveBuffer(BAD_BYTES.buffer.slice(0))
      await Promise.resolve()
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.updateNews).toHaveBeenCalledOnce())
    apiMocks.updateNews.mockClear()

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "base.png", { type: "image/png" })] },
    })
    await screen.findByRole("button", { name: "common:buttons.reset" })

    const staleReset = makeDeferredFile("stale-reset.png")
    fireEvent.change(getFileInput(), { target: { files: [staleReset.file] } })
    await user.click(screen.getByRole("button", { name: "common:buttons.reset" }))

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.updateNews).toHaveBeenCalledOnce())

    await act(async () => {
      staleReset.resolveBuffer(BAD_BYTES.buffer.slice(0))
      await Promise.resolve()
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    view.client.clear()
  })

  it("keeps the newer selection when an older image check resolves later", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:newer")
    renderDialog()

    const slowOlder = makeDeferredFile("older.png")
    fireEvent.change(getFileInput(), { target: { files: [slowOlder.file] } })
    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "newer.png", { type: "image/png" })] },
    })
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "news:alt.editPreview" })).toHaveAttribute(
        "src",
        "blob:newer"
      )
    )

    await act(async () => {
      slowOlder.resolveBuffer(BAD_BYTES.buffer.slice(0))
      await Promise.resolve()
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("img", { name: "news:alt.editPreview" })).toHaveAttribute(
      "src",
      "blob:newer"
    )
    expect(createObjectURL).toHaveBeenCalledOnce()
  })

  it("keeps awaiting a newer pending image check when an older check settles first", async () => {
    const user = userEvent.setup()
    renderDialog()

    const first = makeDeferredFile("first.png")
    const second = makeDeferredFile("second.png")

    fireEvent.change(getFileInput(), { target: { files: [first.file] } })
    fireEvent.change(getFileInput(), { target: { files: [second.file] } })

    await act(async () => {
      first.resolveBuffer(BAD_BYTES.buffer.slice(0))
      await Promise.resolve()
      await Promise.resolve()
    })

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(apiMocks.updateNews).not.toHaveBeenCalled()

    await act(async () => {
      second.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })

    await waitFor(() =>
      expect(apiMocks.uploadNewsImage).toHaveBeenCalledExactlyOnceWith(
        second.file,
        expect.any(AbortSignal)
      )
    )
    await waitFor(() =>
      expect(apiMocks.updateNews).toHaveBeenCalledWith(
        "news-1",
        expect.objectContaining({ image_url: "https://example.test/uploaded.png" }),
        "v1"
      )
    )
  })

  it("describes changed conflict fields with image preview and resets preview on use latest", async () => {
    const user = userEvent.setup()
    apiMocks.updateNews.mockRejectedValueOnce(editConflictError())
    apiMocks.fetchNewsItem.mockResolvedValue({
      status: 200,
      data: {
        id: "news-1",
        title: "Their title",
        content: "Their content",
        title_en: "Their title EN",
        content_en: initialData.content_en,
        image_url: "https://example.test/theirs.png",
        version: "v2",
      },
    })
    renderDialog()

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "staged.png", { type: "image/png" })] },
    })
    await screen.findByRole("button", { name: "common:buttons.reset" })
    expect(screen.getByRole("img", { name: "news:alt.editPreview" })).toHaveAttribute(
      "src",
      "blob:staged"
    )

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    await screen.findByText("Their title")

    const terms = Array.from(document.querySelectorAll("dt"))
    const termFor = (label: string) => {
      const match = terms.find((node) => node.textContent?.includes(label))
      if (!match) throw new Error(`Missing conflict term for ${label}`)
      return match
    }
    expect(termFor("news:form.title")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.content")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.title_en")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.image")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.content_en")).not.toHaveTextContent("editConflict.changedMark")
    expect(screen.getByRole("img", { name: "editConflict.imageAlt" })).toHaveAttribute(
      "src",
      "https://example.test/theirs.png"
    )

    const contentInput = screen.getByDisplayValue(initialData.content)
    await user.clear(contentInput)
    expect(screen.getByRole("button", { name: "editConflict.saveAnyway" })).toBeDisabled()
    await user.type(contentInput, "Restored content")
    expect(screen.getByRole("button", { name: "editConflict.saveAnyway" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "editConflict.useLatest" }))

    expect(screen.getByRole("img", { name: "news:alt.editPreview" })).toHaveAttribute(
      "src",
      "https://example.test/theirs.png"
    )
    expect(screen.getByRole("button", { name: "common:buttons.uploadPhoto" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "common:buttons.reset" })).not.toBeInTheDocument()
  })

  it("rebases conflict diffs against the adopted version after a second conflict", async () => {
    const user = userEvent.setup()
    apiMocks.updateNews
      .mockRejectedValueOnce(editConflictError())
      .mockRejectedValueOnce(editConflictError())
    apiMocks.fetchNewsItem
      .mockResolvedValueOnce({
        status: 200,
        data: {
          id: "news-1",
          title: initialData.title,
          content: "Version 2 content",
          title_en: "Version 2 title EN",
          content_en: initialData.content_en,
          image_url: initialData.image_url,
          version: "v2",
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          id: "news-1",
          title: initialData.title,
          content: "Version 2 content",
          title_en: "Version 2 title EN",
          content_en: "Version 3 content EN",
          image_url: initialData.image_url,
          version: "v3",
        },
      })
    renderDialog()

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    await screen.findByText("Version 2 content")
    await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    const notice = await screen.findByRole("heading", { name: "editConflict.latestTitle" })
    const container = notice.parentElement
    if (!container) throw new Error("Expected conflict notice container")
    await within(container).findByText("Version 3 content EN")

    const terms = Array.from(container.querySelectorAll("dt"))
    const termFor = (label: string) => {
      const match = terms.find((node) => node.textContent?.includes(label))
      if (!match) throw new Error(`Missing conflict term for ${label}`)
      return match
    }
    expect(termFor("news:form.content_en")).toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.content")).not.toHaveTextContent("editConflict.changedMark")
    expect(termFor("news:form.title_en")).not.toHaveTextContent("editConflict.changedMark")
  })
})
