import type { ComponentProps } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const apiMocks = vi.hoisted(() => ({
  fetchNewsItem: vi.fn(),
  updateNews: vi.fn(),
  uploadNewsImage: vi.fn(),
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

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const INVALID_HEADER_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18])

const initialData = {
  title: "Campus news title",
  content: "Campus news content",
  title_en: "Campus news title in English",
  content_en: "Campus news content in English",
  image_url: "https://example.test/initial.png",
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

let activeClient: QueryClient | null = null

function renderDialog(overrides: Partial<ComponentProps<typeof NewsDetailEditDialog>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  activeClient = client
  const view = render(
    <QueryClientProvider client={client}>
      <NewsDetailEditDialog {...makeProps(overrides)} />
    </QueryClientProvider>
  )
  return { ...view, client }
}

function getFileInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected file input to be rendered")
  return input
}

function makeDeferredFile(name: string) {
  let resolveBuffer: (buffer: ArrayBuffer) => void = () => undefined
  const pending = new Promise<ArrayBuffer>((resolve) => {
    resolveBuffer = resolve
  })
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
  return {
    file,
    resolveBytes: (bytes: Uint8Array) => {
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      resolveBuffer(copy.buffer)
    },
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve()
  }
}

beforeEach(() => {
  apiMocks.fetchNewsItem.mockReset()
  apiMocks.updateNews.mockReset().mockResolvedValue({ data: { ...initialData } })
  apiMocks.uploadNewsImage.mockReset().mockResolvedValue("https://example.test/uploaded.png")
})

afterEach(() => {
  activeClient?.clear()
  activeClient = null
  vi.restoreAllMocks()
})

describe("NewsDetailEditDialog image check edge cases", () => {
  it("ignores a pending image check after reopening the dialog", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stale")
    const stale = makeDeferredFile("stale.png")
    const view = renderDialog()

    fireEvent.change(getFileInput(), { target: { files: [stale.file] } })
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
      stale.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })

    expect(createObjectURL).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "common:buttons.uploadPhoto" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "common:buttons.reset" })).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog
          {...makeProps({
            open: true,
            initialData: { ...initialData, title: "Refreshed title" },
          })}
        />
      </QueryClientProvider>
    )
    expect(screen.getByDisplayValue("Refreshed title")).toBeInTheDocument()
  })

  it("ignores an earlier session's check even after selecting a new file", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:current")
    const stale = makeDeferredFile("stale.png")
    const current = makeDeferredFile("current.png")
    const view = renderDialog()

    fireEvent.change(getFileInput(), { target: { files: [stale.file] } })
    view.rerender(
      <QueryClientProvider client={view.client}>
        <NewsDetailEditDialog {...makeProps({ newsId: "news-next" })} />
      </QueryClientProvider>
    )
    fireEvent.change(getFileInput(), { target: { files: [current.file] } })

    await act(async () => {
      stale.resolveBytes(INVALID_HEADER_BYTES)
      await flushMicrotasks()
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      current.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })
    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(current.file)
    expect(screen.getByRole("button", { name: "common:buttons.changePhoto" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("saves a switched news item without waiting for an earlier item's pending check", async () => {
    const previous = makeDeferredFile("previous.png")
    const nextData = {
      ...initialData,
      title: "Next item title",
      image_url: "https://example.test/next.png",
    }
    const view = renderDialog()

    try {
      fireEvent.change(getFileInput(), { target: { files: [previous.file] } })
      view.rerender(
        <QueryClientProvider client={view.client}>
          <NewsDetailEditDialog {...makeProps({ newsId: "news-next", initialData: nextData })} />
        </QueryClientProvider>
      )

      fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await act(async () => {
        await flushMicrotasks()
      })

      expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
      expect(apiMocks.updateNews).toHaveBeenCalledExactlyOnceWith("news-next", nextData, undefined)
    } finally {
      await act(async () => {
        previous.resolveBytes(INVALID_HEADER_BYTES)
      })
    }
  })

  it("clears an image validation alert when reopening the dialog", async () => {
    const view = renderDialog()
    const badFile = new File([new Uint8Array(4)], "bad.gif", { type: "image/gif" })

    fireEvent.change(getFileInput(), { target: { files: [badFile] } })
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
  })

  it("ignores a pending image check that resolves after resetting the preview", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first")
    const second = makeDeferredFile("second.png")
    renderDialog()

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
    })
    const resetButton = await screen.findByRole("button", { name: "common:buttons.reset" })
    createObjectURL.mockClear()

    fireEvent.change(getFileInput(), { target: { files: [second.file] } })
    fireEvent.click(resetButton)
    expect(screen.getByRole("button", { name: "common:buttons.uploadPhoto" })).toBeInTheDocument()

    await act(async () => {
      second.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })

    expect(createObjectURL).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "common:buttons.uploadPhoto" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "common:buttons.reset" })).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("ignores a check pending before reset even after selecting a new file", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview")
    const stale = makeDeferredFile("stale.png")
    const current = makeDeferredFile("current.png")
    renderDialog()

    fireEvent.change(getFileInput(), {
      target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
    })
    const resetButton = await screen.findByRole("button", { name: "common:buttons.reset" })
    createObjectURL.mockClear()

    fireEvent.change(getFileInput(), { target: { files: [stale.file] } })
    fireEvent.click(resetButton)
    fireEvent.change(getFileInput(), { target: { files: [current.file] } })

    await act(async () => {
      stale.resolveBytes(INVALID_HEADER_BYTES)
      await flushMicrotasks()
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      current.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })
    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(current.file)
    expect(screen.getByRole("button", { name: "common:buttons.changePhoto" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("saves without waiting for a pending image check after resetting the preview", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first")
    const pending = makeDeferredFile("pending.png")
    renderDialog()

    try {
      fireEvent.change(getFileInput(), {
        target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
      })
      const resetButton = await screen.findByRole("button", { name: "common:buttons.reset" })

      fireEvent.change(getFileInput(), { target: { files: [pending.file] } })
      fireEvent.click(resetButton)
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await act(async () => {
        await flushMicrotasks()
      })

      expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
      expect(apiMocks.updateNews).toHaveBeenCalledExactlyOnceWith("news-1", initialData, undefined)
    } finally {
      await act(async () => {
        pending.resolveBytes(INVALID_HEADER_BYTES)
      })
    }
  })

  it("keeps the newer image selection when an earlier pending check finishes afterward", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:second")
    const first = makeDeferredFile("first.png")
    const second = makeDeferredFile("second.png")
    renderDialog()

    fireEvent.change(getFileInput(), { target: { files: [first.file] } })
    fireEvent.change(getFileInput(), { target: { files: [second.file] } })

    await act(async () => {
      second.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })
    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(second.file)
    expect(screen.getByRole("button", { name: "common:buttons.changePhoto" })).toBeInTheDocument()

    await act(async () => {
      first.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })
    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(second.file)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(apiMocks.uploadNewsImage).toHaveBeenCalledExactlyOnceWith(
      second.file,
      expect.any(AbortSignal)
    )
  })

  it("keeps awaiting the newer image check on save after an earlier check finishes", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:second")
    const first = makeDeferredFile("first.png")
    const second = makeDeferredFile("second.png")
    renderDialog()

    fireEvent.change(getFileInput(), { target: { files: [first.file] } })
    fireEvent.change(getFileInput(), { target: { files: [second.file] } })

    await act(async () => {
      first.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(apiMocks.updateNews).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "common:buttons.saving" })).toBeInTheDocument()

    await act(async () => {
      second.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })

    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(second.file)
    expect(apiMocks.uploadNewsImage).toHaveBeenCalledExactlyOnceWith(
      second.file,
      expect.any(AbortSignal)
    )
    expect(apiMocks.updateNews).toHaveBeenCalledExactlyOnceWith(
      "news-1",
      expect.objectContaining({ image_url: "https://example.test/uploaded.png" }),
      undefined
    )
  })
})
