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
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { editConflictError } from "@/tests/helpers/editConflictError"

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
  it.each(["newsId change", "reset preview"] as const)(
    "ignores a pending check after %s even when a new file is selected",
    async (boundary) => {
      const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:current")
      const stale = makeDeferredFile("stale.png")
      const current = makeDeferredFile("current.png")
      const view = renderDialog()

      if (boundary === "reset preview") {
        fireEvent.change(getFileInput(), {
          target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
        })
        await screen.findByRole("button", { name: "common:buttons.reset" })
        createObjectURL.mockClear()
      }

      fireEvent.change(getFileInput(), { target: { files: [stale.file] } })
      if (boundary === "newsId change") {
        view.rerender(
          <QueryClientProvider client={view.client}>
            <NewsDetailEditDialog {...makeProps({ newsId: "news-next" })} />
          </QueryClientProvider>
        )
      } else {
        fireEvent.click(screen.getByRole("button", { name: "common:buttons.reset" }))
      }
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
    }
  )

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

  it("stops a save if the dialog unmounts just as the image check finishes", async () => {
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const onClose = vi.fn()
    const view = renderDialog({ onSuccess, onError, onClose })
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockImplementationOnce(() => {
      view.unmount()
      return "blob:unmounted-after-check"
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const pending = makeDeferredFile("pending.png")

    fireEvent.change(getFileInput(), { target: { files: [pending.file] } })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await act(async () => {
      pending.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })

    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(pending.file)
    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(apiMocks.updateNews).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe("NewsDetailEditDialog session change edge cases", () => {
  it("stops a save after the session changes while the image check is pending", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stale-session")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const pending = makeDeferredFile("pending.png")
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const onClose = vi.fn()
    renderDialog({ onSuccess, onError, onClose })

    fireEvent.change(getFileInput(), { target: { files: [pending.file] } })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    invalidateSessionEpoch()

    await act(async () => {
      pending.resolveBytes(PNG_BYTES)
      await flushMicrotasks()
    })

    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(apiMocks.updateNews).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it.each<[string, () => unknown]>([
    ["a save error", () => new Error("server error")],
    ["an edit conflict", editConflictError],
  ])("ignores %s that arrives after the session changes", async (_label, createError) => {
    let rejectSave: (error: unknown) => void = () => undefined
    let pendingSave: Promise<{ data: typeof initialData }> = Promise.resolve({
      data: { ...initialData },
    })
    apiMocks.updateNews.mockImplementationOnce(() => {
      pendingSave = new Promise((_resolve, reject) => {
        rejectSave = reject
      })
      return pendingSave
    })
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const onClose = vi.fn()
    renderDialog({
      initialData: { ...initialData, version: "v1" },
      onSuccess,
      onError,
      onClose,
    })

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(apiMocks.updateNews).toHaveBeenCalledOnce()

    invalidateSessionEpoch()

    await act(async () => {
      rejectSave(createError())
      await pendingSave.catch(() => undefined)
      await flushMicrotasks()
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()
    expect(onError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})
