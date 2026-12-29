import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { CanceledError } from "axios"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  createNews: vi.fn(),
  uploadNewsImage: vi.fn(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/api/news", () => ({
  createNews: mocks.createNews,
  uploadNewsImage: mocks.uploadNewsImage,
}))

import { NewsFormDialog } from "@/features/news/components/NewsFormDialog"
import { createI18nInstance } from "@/i18n/config"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function createAbortableUpload(onSignal: (signal: AbortSignal | undefined) => void) {
  return (_file: File, signal?: AbortSignal) => {
    onSignal(signal)
    return new Promise<string>((_resolve, reject) => {
      if (!signal) return
      signal.addEventListener("abort", () => reject(new CanceledError("canceled")), { once: true })
    })
  }
}

function getFileInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected file input to be rendered")
  return input
}

function renderDialog(open = true) {
  const i18n = createI18nInstance("en")
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onClose = vi.fn()
  const wrap = (isOpen: boolean) => (
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <NewsFormDialog open={isOpen} onClose={onClose} />
      </I18nextProvider>
    </QueryClientProvider>
  )
  const view = render(wrap(open))
  return {
    ...view,
    client,
    i18n,
    onClose,
    rerenderOpen: (isOpen: boolean) => view.rerender(wrap(isOpen)),
  }
}

async function fillAndStartUpload(
  user: ReturnType<typeof userEvent.setup>,
  i18n: ReturnType<typeof createI18nInstance>
) {
  await user.type(screen.getByLabelText(`${i18n.t("news:form.title")}*`), "Draft title")
  await user.type(screen.getByLabelText(`${i18n.t("news:form.content")}*`), "Draft content")
  await user.upload(getFileInput(), new File([PNG_BYTES], "cover.png", { type: "image/png" }))
  const publish = screen.getByRole("button", { name: i18n.t("news:actions.publish") })
  await waitFor(() => expect(publish).toBeEnabled())
  await user.click(publish)
  await waitFor(() => expect(mocks.uploadNewsImage).toHaveBeenCalledOnce())
  await screen.findByRole("button", { name: i18n.t("common:buttons.cancelUpload") })
}

describe("NewsFormDialog contracts", () => {
  beforeEach(() => {
    mocks.createNews.mockReset().mockResolvedValue({ data: {} })
    mocks.uploadNewsImage.mockReset()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:form-preview")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("restricts the cover file picker to the supported image MIME types", () => {
    const { client } = renderDialog()
    expect(getFileInput()).toHaveAttribute("accept", "image/jpeg,image/png,image/webp")
    client.clear()
  })

  it("aborts an in-flight upload when closed externally and reopens ready to publish", async () => {
    const user = userEvent.setup()
    let capturedSignal: AbortSignal | undefined
    mocks.uploadNewsImage.mockImplementationOnce(
      createAbortableUpload((signal) => {
        capturedSignal = signal
      })
    )
    const { client, i18n, rerenderOpen } = renderDialog()

    await fillAndStartUpload(user, i18n)
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    await act(async () => {
      rerenderOpen(false)
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
    expect(capturedSignal?.aborted).toBe(true)

    await act(async () => {
      rerenderOpen(true)
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
    expect(
      screen.queryByRole("button", { name: i18n.t("common:buttons.cancelUpload") })
    ).not.toBeInTheDocument()
    expect(mocks.createNews).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    client.clear()
  })

  it("aborts an in-flight upload on unmount", async () => {
    const user = userEvent.setup()
    let capturedSignal: AbortSignal | undefined
    mocks.uploadNewsImage.mockImplementationOnce(
      createAbortableUpload((signal) => {
        capturedSignal = signal
      })
    )
    const { client, i18n, unmount } = renderDialog()

    await fillAndStartUpload(user, i18n)
    expect(capturedSignal?.aborted).toBe(false)

    await act(async () => {
      unmount()
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
    expect(capturedSignal?.aborted).toBe(true)
    expect(mocks.createNews).not.toHaveBeenCalled()
    client.clear()
  })
})
