import type * as FocusTrap from "focus-trap"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { CanceledError } from "axios"
import { useState, type ComponentProps } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  fetchNewsItem: vi.fn(),
  updateNews: vi.fn(),
  uploadNewsImage: vi.fn(),
}))

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<typeof FocusTrap>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      }),
  }
})

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/api/news", () => ({
  fetchNewsItem: mocks.fetchNewsItem,
  updateNews: mocks.updateNews,
  uploadNewsImage: mocks.uploadNewsImage,
}))

import { NewsDetailEditDialog } from "@/components/news/NewsDetailEditDialog"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"

type SupportedLocale = "en" | "ru"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const LOCALES: readonly { language: SupportedLocale; cancelUploadLabel: string }[] = [
  { language: "en", cancelUploadLabel: "Cancel upload" },
  { language: "ru", cancelUploadLabel: "Отменить загрузку" },
]

const initialData = {
  title: "Localized title",
  content: "Localized content",
  title_en: "English display title",
  content_en: "English display content",
  image_url: "https://example.test/initial-cover.png",
  version: "v1",
}

const sourceRecord = {
  id: "news-1",
  title: "Russian source title",
  content: "Russian source content",
  title_en: "Russian source English title",
  content_en: "Russian source English content",
  image_url: "https://example.test/source-cover.png",
  version: "v1",
}

let previousUrl = "/"
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | null = null
let activeQueryClient: QueryClient | null = null

function createDeferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createSignalCapture() {
  let current: AbortSignal | undefined
  return {
    record(signal: unknown) {
      current = signal instanceof AbortSignal ? signal : undefined
      return current
    },
    get signal() {
      return current
    },
  }
}

function createAbortablePendingUpload(signal?: AbortSignal) {
  return new Promise<string>((_resolve, reject) => {
    if (!signal) return
    signal.addEventListener("abort", () => reject(new CanceledError("canceled")), { once: true })
  })
}

function getFileInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected file input to be rendered")
  return input
}

function renderDialog(
  language: SupportedLocale,
  overrides: Partial<ComponentProps<typeof NewsDetailEditDialog>> = {}
) {
  const i18n = createI18nInstance(language)
  const queryClient = createTestQueryClient()
  activeQueryClient = queryClient
  const onClose = vi.fn()
  const onSuccess = vi.fn()
  const onError = vi.fn()

  function DialogHost() {
    const [open, setOpen] = useState(true)
    return (
      <NewsDetailEditDialog
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        newsId="news-1"
        language={language}
        initialData={initialData}
        onSuccess={onSuccess}
        onError={onError}
        {...overrides}
      />
    )
  }

  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <DialogHost />
      </I18nextProvider>
    </QueryClientProvider>
  )

  return { i18n, onClose, onSuccess, onError }
}

async function mountOnForm(language: SupportedLocale) {
  const i18n = createI18nInstance(language)
  const queryClient = createTestQueryClient()
  activeQueryClient = queryClient
  const onClose = vi.fn()
  const onSuccess = vi.fn()
  const onError = vi.fn()

  function FormPage() {
    const [open, setOpen] = useState(true)
    return (
      <NewsDetailEditDialog
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        newsId="news-1"
        language={language}
        initialData={initialData}
        onSuccess={onSuccess}
        onError={onError}
      />
    )
  }

  window.history.replaceState({}, "", "/prev")
  const history = createBrowserHistory()
  activeHistory = history

  const rootRoute = createRootRoute({ component: Outlet })
  const prevRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/prev",
    component: () => <div>previous page</div>,
  })
  const formRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/form",
    component: FormPage,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([prevRoute, formRoute]),
    history,
  })

  await router.load()
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <RouterProvider router={router} />
      </I18nextProvider>
    </QueryClientProvider>
  )

  await screen.findByText("previous page")
  await act(async () => {
    router.history.push("/form", {})
  })
  await screen.findByRole("dialog", { name: i18n.t("news:dialogs.edit.title") })

  return { i18n, router, onClose, onSuccess, onError }
}

const titleInput = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByLabelText(`${i18n.t("news:form.title")}*`)

const contentInput = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByLabelText(`${i18n.t("news:form.content")}*`)

async function waitForForm(i18n: ReturnType<typeof createI18nInstance>, language: SupportedLocale) {
  const expectedTitle = language === "en" ? sourceRecord.title : initialData.title
  const expectedContent = language === "en" ? sourceRecord.content : initialData.content
  await waitFor(() => expect(titleInput(i18n)).toHaveValue(expectedTitle))
  return { expectedTitle, expectedContent }
}

async function editDraftAndStartUpload(
  user: ReturnType<typeof userEvent.setup>,
  i18n: ReturnType<typeof createI18nInstance>,
  language: SupportedLocale
) {
  const base = await waitForForm(i18n, language)
  await user.type(titleInput(i18n), " updated")
  await user.type(contentInput(i18n), " updated")
  await user.upload(getFileInput(), new File([PNG_BYTES], "cover.png", { type: "image/png" }))
  expect(await screen.findByRole("img", { name: i18n.t("news:alt.editPreview") })).toHaveAttribute(
    "src",
    "blob:staged-cover"
  )
  await user.click(screen.getByRole("button", { name: i18n.t("common:buttons.save") }))
  await waitFor(() => expect(mocks.uploadNewsImage).toHaveBeenCalledOnce())
  return {
    updatedTitle: `${base.expectedTitle} updated`,
    updatedContent: `${base.expectedContent} updated`,
  }
}

beforeEach(() => {
  previousUrl = window.location.pathname + window.location.search + window.location.hash
  previousState = window.history.state
  useAuthStore.setState({ user: testUser })
  mocks.fetchNewsItem.mockReset().mockResolvedValue({ status: 200, data: sourceRecord })
  mocks.updateNews.mockReset().mockResolvedValue({ data: { ...sourceRecord } })
  mocks.uploadNewsImage.mockReset()
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:staged-cover")
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
})

afterEach(() => {
  try {
    cleanup()
    activeHistory?.destroy()
    activeQueryClient?.clear()
  } finally {
    activeHistory = null
    activeQueryClient = null
    window.history.replaceState(previousState, "", previousUrl)
    useAuthStore.setState({ user: null })
    vi.restoreAllMocks()
  }
})

describe("NewsDetailEditDialog upload cancel", () => {
  it.each(LOCALES)(
    "cancels an in-flight upload in $language without updating or losing edits and allows resubmit",
    async ({ language, cancelUploadLabel }) => {
      const user = userEvent.setup()
      const capture = createSignalCapture()
      mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) =>
        createAbortablePendingUpload(capture.record(signal))
      )
      const { i18n, onClose, onSuccess, onError } = renderDialog(language)

      const { updatedTitle, updatedContent } = await editDraftAndStartUpload(user, i18n, language)
      expect(capture.signal).toBeInstanceOf(AbortSignal)
      expect(capture.signal?.aborted).toBe(false)

      await user.click(screen.getByRole("button", { name: cancelUploadLabel }))

      expect(capture.signal?.aborted).toBe(true)
      expect(mocks.updateNews).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: cancelUploadLabel })).not.toBeInTheDocument()
      )
      await waitFor(() =>
        expect(screen.getByRole("button", { name: i18n.t("common:buttons.save") })).toBeEnabled()
      )
      expect(titleInput(i18n)).toHaveValue(updatedTitle)
      expect(contentInput(i18n)).toHaveValue(updatedContent)
      expect(screen.getByRole("img", { name: i18n.t("news:alt.editPreview") })).toHaveAttribute(
        "src",
        "blob:staged-cover"
      )

      mocks.uploadNewsImage.mockResolvedValueOnce("https://example.test/retried.png")
      await user.click(screen.getByRole("button", { name: i18n.t("common:buttons.save") }))

      await waitFor(() => expect(mocks.uploadNewsImage).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(mocks.updateNews).toHaveBeenCalledOnce())
      expect(mocks.updateNews).toHaveBeenCalledWith(
        "news-1",
        expect.objectContaining({
          title: updatedTitle,
          content: updatedContent,
          image_url: "https://example.test/retried.png",
        }),
        "v1"
      )
      await waitFor(() =>
        expect(onSuccess).toHaveBeenCalledWith(i18n.t("news:notifications.updated"))
      )
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(onError).not.toHaveBeenCalled()
    }
  )

  it("does not update news or call onError when the upload resolves just before abort", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    const deferredUpload = createDeferred<string>()
    mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) => {
      const recorded = capture.record(signal)
      recorded?.addEventListener(
        "abort",
        () => deferredUpload.resolve("https://example.test/late.png"),
        { once: true }
      )
      return deferredUpload.promise
    })
    const { i18n, onError } = renderDialog("ru")

    await editDraftAndStartUpload(user, i18n, "ru")
    expect(capture.signal).toBeInstanceOf(AbortSignal)

    await user.click(screen.getByRole("button", { name: "Отменить загрузку" }))

    expect(capture.signal?.aborted).toBe(true)
    await act(async () => {
      await deferredUpload.promise
    })
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Отменить загрузку" })).not.toBeInTheDocument()
    )
    await waitFor(() =>
      expect(screen.getByRole("button", { name: i18n.t("common:buttons.save") })).toBeEnabled()
    )
    expect(mocks.updateNews).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it("drops the upload of a form closed from outside and reopens it ready to save", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) =>
      createAbortablePendingUpload(capture.record(signal))
    )
    const i18n = createI18nInstance("ru")
    const queryClient = createTestQueryClient()
    activeQueryClient = queryClient
    const onError = vi.fn()
    const dialog = (open: boolean) => (
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <NewsDetailEditDialog
            open={open}
            onClose={vi.fn()}
            newsId="news-1"
            language="ru"
            initialData={initialData}
            onSuccess={vi.fn()}
            onError={onError}
          />
        </I18nextProvider>
      </QueryClientProvider>
    )
    const { rerender } = render(dialog(true))
    await editDraftAndStartUpload(user, i18n, "ru")

    rerender(dialog(false))
    await waitFor(() => expect(capture.signal?.aborted).toBe(true))
    rerender(dialog(true))

    await waitFor(() =>
      expect(screen.getByRole("button", { name: i18n.t("common:buttons.save") })).toBeEnabled()
    )
    expect(screen.queryByRole("button", { name: "Отменить загрузку" })).not.toBeInTheDocument()
    expect(mocks.updateNews).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it("asks nothing on Escape while uploading, and Cancel upload still stops it", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) =>
      createAbortablePendingUpload(capture.record(signal))
    )
    const { i18n, onClose, onError } = renderDialog("en")

    await editDraftAndStartUpload(user, i18n, "en")
    expect(capture.signal).toBeInstanceOf(AbortSignal)

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(capture.signal?.aborted).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: i18n.t("common:buttons.cancel") })).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "Cancel upload" }))

    expect(capture.signal?.aborted).toBe(true)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: i18n.t("common:buttons.cancel") })).toBeEnabled()
    )
    expect(mocks.updateNews).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it("stays on the form on Back while uploading, asking nothing", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) =>
      createAbortablePendingUpload(capture.record(signal))
    )
    const { i18n, router, onClose } = await mountOnForm("en")

    await editDraftAndStartUpload(user, i18n, "en")

    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true })
    )
    window.history.back()
    await popped

    await waitFor(() => expect(window.location.pathname).toBe("/form"))
    expect(router.state.location.pathname).toBe("/form")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(capture.signal?.aborted).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("hides Cancel upload, asks nothing while updateNews runs, then closes", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    const deferredSave = createDeferred<{ data: typeof sourceRecord }>()
    mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) => {
      capture.record(signal)
      return Promise.resolve("https://example.test/uploaded.png")
    })
    mocks.updateNews.mockImplementationOnce(() => deferredSave.promise)
    const { i18n, onClose, onSuccess, onError } = renderDialog("en")

    try {
      await editDraftAndStartUpload(user, i18n, "en")
      await waitFor(() => expect(mocks.updateNews).toHaveBeenCalledOnce())
      // The third argument is the version the form was filled from, not a signal.
      expect(mocks.updateNews.mock.calls[0]?.[2]).toBe(sourceRecord.version)

      expect(screen.queryByRole("button", { name: "Cancel upload" })).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: i18n.t("common:buttons.saving") })).toHaveAttribute(
        "aria-disabled",
        "true"
      )

      await user.keyboard("{Escape}")
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      await act(async () => {
        deferredSave.resolve({ data: { ...sourceRecord } })
      })
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(capture.signal?.aborted).toBe(false)
      expect(onSuccess).toHaveBeenCalledWith(i18n.t("news:notifications.updated"))
      expect(onError).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        deferredSave.resolve({ data: { ...sourceRecord } })
      })
    }
  })
})
