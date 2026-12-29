import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

const apiMocks = vi.hoisted(() => ({
  createNews: vi.fn(),
  uploadNewsImage: vi.fn(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/api/news", () => ({
  createNews: apiMocks.createNews,
  uploadNewsImage: apiMocks.uploadNewsImage,
}))

import { NewsFormDialog } from "../NewsFormDialog"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeCreatedNewsResponse(): { data: NewsItem } {
  return {
    data: {
      id: "123e4567-e89b-12d3-a456-426614174000",
      title: "Deferred header",
      content: "Waiting for magic bytes.",
      created_at: "2026-01-15T10:00:00.000Z",
      image_url_optimized: "https://cdn.example.com/slow.png",
      likes_count: 0,
      comments_count: 0,
      is_liked: false,
    },
  }
}

const activeClients: QueryClient[] = []

function renderDialog() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  activeClients.push(queryClient)
  const i18n = createLazyI18n({ news: enNews, common: enCommon })
  const onClose = vi.fn()

  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <NewsFormDialog open onClose={onClose} />
      </I18nextProvider>
    </QueryClientProvider>
  )

  return { onClose }
}

describe("NewsFormDialog re-entrant submit edges", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:news-preview")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    cleanup()
    for (const client of activeClients.splice(0)) {
      client.clear()
    }
    vi.restoreAllMocks()
  })

  it("prevents default on a re-entrant submit during the image header check", async () => {
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pendingBuffer = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const image = new File([PNG_BYTES], "slow.png", { type: "image/png" })
    vi.spyOn(image, "slice").mockReturnValue({
      arrayBuffer: () => pendingBuffer,
    } as Blob)

    apiMocks.uploadNewsImage.mockResolvedValueOnce("https://cdn.example.com/slow.png")
    apiMocks.createNews.mockResolvedValueOnce(makeCreatedNewsResponse())

    const { onClose } = renderDialog()

    fireEvent.change(screen.getByLabelText(/^Title(?! \()/i), {
      target: { value: "Deferred header" },
    })
    fireEvent.change(screen.getByLabelText(/^News text(?! \()/i), {
      target: { value: "Waiting for magic bytes." },
    })
    const imageInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!imageInput) throw new Error("Expected file input to be rendered")
    fireEvent.change(imageInput, { target: { files: [image] } })

    const form = document.getElementById("news-form")
    if (!(form instanceof HTMLFormElement)) throw new Error("Expected news form to be rendered")

    const firstSubmit = createEvent.submit(form)
    const secondSubmit = createEvent.submit(form)
    fireEvent(form, firstSubmit)
    fireEvent(form, secondSubmit)

    expect(firstSubmit.defaultPrevented).toBe(true)
    expect(secondSubmit.defaultPrevented).toBe(true)
    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()

    resolveBuffer(PNG_BYTES.buffer.slice(0))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(apiMocks.uploadNewsImage).toHaveBeenCalledTimes(1)
    expect(apiMocks.createNews).toHaveBeenCalledTimes(1)
  })
})
