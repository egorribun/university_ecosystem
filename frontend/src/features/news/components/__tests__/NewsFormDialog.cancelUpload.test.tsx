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
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { CanceledError } from "axios"
import { useState } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  createNews: vi.fn(),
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
  createNews: mocks.createNews,
  uploadNewsImage: mocks.uploadNewsImage,
}))

import { NewsFormDialog } from "@/features/news/components/NewsFormDialog"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"

type SupportedLocale = "en" | "ru"
type CloseWay = "Escape" | "Cancel"

const LOCALES: readonly { language: SupportedLocale; cancelUploadLabel: string }[] = [
  { language: "en", cancelUploadLabel: "Cancel upload" },
  { language: "ru", cancelUploadLabel: "Отменить загрузку" },
]

const CLOSE_WAYS: readonly CloseWay[] = ["Escape", "Cancel"]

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

function renderDialog(language: SupportedLocale) {
  const i18n = createI18nInstance(language)
  const queryClient = createTestQueryClient()
  activeQueryClient = queryClient
  const onClose = vi.fn()
  const onSuccess = vi.fn()

  function DialogHost() {
    const [open, setOpen] = useState(true)
    return (
      <NewsFormDialog
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        onSuccess={onSuccess}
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

  return { i18n, onClose, onSuccess }
}

async function mountOnForm(language: SupportedLocale) {
  const i18n = createI18nInstance(language)
  const queryClient = createTestQueryClient()
  activeQueryClient = queryClient
  const onClose = vi.fn()
  const onSuccess = vi.fn()

  function FormPage() {
    const [open, setOpen] = useState(true)
    return (
      <NewsFormDialog
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        onSuccess={onSuccess}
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
  await screen.findByRole("dialog", { name: i18n.t("news:dialogs.create.title") })

  return { i18n, router, onClose, onSuccess }
}

const titleInput = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByLabelText(`${i18n.t("news:form.title")}*`)

const contentInput = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByLabelText(`${i18n.t("news:form.content")}*`)

const publishButton = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByRole("button", { name: i18n.t("news:actions.publish") })

async function closeBy(
  user: ReturnType<typeof userEvent.setup>,
  i18n: ReturnType<typeof createI18nInstance>,
  way: CloseWay
) {
  if (way === "Escape") {
    await user.keyboard("{Escape}")
    return
  }
  await user.click(screen.getByRole("button", { name: i18n.t("common:buttons.cancel") }))
}

async function fillDraftAndStartUpload(
  user: ReturnType<typeof userEvent.setup>,
  i18n: ReturnType<typeof createI18nInstance>
) {
  await user.type(titleInput(i18n), "Draft title")
  await user.type(contentInput(i18n), "Draft content")
  await user.upload(getFileInput(), new File(["image"], "cover.png", { type: "image/png" }))
  expect(screen.getByRole("img", { name: i18n.t("news:alt.newCover") })).toHaveAttribute(
    "src",
    "blob:news-preview"
  )
  await waitFor(() => expect(publishButton(i18n)).toBeEnabled())
  await user.click(publishButton(i18n))
  await waitFor(() => expect(mocks.uploadNewsImage).toHaveBeenCalledOnce())
}

beforeEach(() => {
  previousUrl = window.location.pathname + window.location.search + window.location.hash
  previousState = window.history.state
  useAuthStore.setState({ user: testUser })
  mocks.createNews.mockReset().mockResolvedValue({ data: {} })
  mocks.uploadNewsImage.mockReset()
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:news-preview")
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

describe("NewsFormDialog upload cancel", () => {
  it.each(LOCALES)(
    "cancels an in-flight upload in $language without creating news or losing edits and allows resubmit",
    async ({ language, cancelUploadLabel }) => {
      const user = userEvent.setup()
      const capture = createSignalCapture()
      mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) =>
        createAbortablePendingUpload(capture.record(signal))
      )
      const { i18n, onClose, onSuccess } = renderDialog(language)

      await fillDraftAndStartUpload(user, i18n)
      expect(capture.signal).toBeInstanceOf(AbortSignal)
      expect(capture.signal?.aborted).toBe(false)

      await user.click(screen.getByRole("button", { name: cancelUploadLabel }))

      expect(capture.signal?.aborted).toBe(true)
      expect(mocks.createNews).not.toHaveBeenCalled()
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: cancelUploadLabel })).not.toBeInTheDocument()
      )
      await waitFor(() => expect(publishButton(i18n)).toBeEnabled())
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(titleInput(i18n)).toHaveValue("Draft title")
      expect(contentInput(i18n)).toHaveValue("Draft content")
      expect(screen.getByRole("img", { name: i18n.t("news:alt.newCover") })).toHaveAttribute(
        "src",
        "blob:news-preview"
      )

      mocks.uploadNewsImage.mockResolvedValueOnce("https://example.test/retried.png")
      await user.click(publishButton(i18n))

      await waitFor(() => expect(mocks.uploadNewsImage).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(mocks.createNews).toHaveBeenCalledOnce())
      expect(mocks.createNews).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Draft title",
          content: "Draft content",
          image_url: "https://example.test/retried.png",
        })
      )
      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("does not create news or show an error alert when the upload resolves just before abort", async () => {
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
    const { i18n } = renderDialog("en")

    await fillDraftAndStartUpload(user, i18n)
    expect(capture.signal).toBeInstanceOf(AbortSignal)

    await user.click(screen.getByRole("button", { name: "Cancel upload" }))

    expect(capture.signal?.aborted).toBe(true)
    await act(async () => {
      await deferredUpload.promise
    })
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Cancel upload" })).not.toBeInTheDocument()
    )
    await waitFor(() => expect(publishButton(i18n)).toBeEnabled())
    expect(mocks.createNews).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each(CLOSE_WAYS)(
    "asks before discarding on %s while uploading, keeping or aborting based on choice",
    async (way) => {
      const user = userEvent.setup()
      const capture = createSignalCapture()
      mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) =>
        createAbortablePendingUpload(capture.record(signal))
      )
      const { i18n, onClose } = renderDialog("en")

      await fillDraftAndStartUpload(user, i18n)
      expect(capture.signal).toBeInstanceOf(AbortSignal)
      expect(screen.getByRole("button", { name: "Cancel upload" })).toBeInTheDocument()

      await closeBy(user, i18n, way)
      const firstPrompt = await screen.findByRole("alertdialog")
      expect(within(firstPrompt).getByText("Discard your changes?")).toBeInTheDocument()
      expect(capture.signal?.aborted).toBe(false)
      expect(onClose).not.toHaveBeenCalled()

      await user.click(
        within(firstPrompt).getByRole("button", { name: i18n.t("common:buttons.keepEditing") })
      )
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
      expect(capture.signal?.aborted).toBe(false)
      expect(screen.getByRole("button", { name: "Cancel upload" })).toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      await closeBy(user, i18n, way)
      const secondPrompt = await screen.findByRole("alertdialog")
      await user.click(
        within(secondPrompt).getByRole("button", { name: i18n.t("common:buttons.discardChanges") })
      )

      await waitFor(() => expect(capture.signal?.aborted).toBe(true))
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
      expect(mocks.createNews).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("asks before discarding on Back navigation while uploading and aborts before returning to /prev", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    mocks.uploadNewsImage.mockImplementationOnce((_file: File, signal?: AbortSignal) =>
      createAbortablePendingUpload(capture.record(signal))
    )
    const { i18n, router, onClose } = await mountOnForm("en")

    await fillDraftAndStartUpload(user, i18n)
    expect(capture.signal).toBeInstanceOf(AbortSignal)
    expect(screen.getByRole("button", { name: "Cancel upload" })).toBeInTheDocument()

    window.history.back()
    const prompt = await screen.findByRole("alertdialog")
    expect(within(prompt).getByText("Discard your changes?")).toBeInTheDocument()
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    expect(capture.signal?.aborted).toBe(false)
    expect(onClose).not.toHaveBeenCalled()

    await user.click(
      within(prompt).getByRole("button", { name: i18n.t("common:buttons.discardChanges") })
    )

    await waitFor(() => expect(capture.signal?.aborted).toBe(true))
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/prev")
      expect(window.location.pathname).toBe("/prev")
    })
    expect(onClose).toHaveBeenCalledOnce()
    expect(mocks.createNews).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("hides Cancel upload, disables Cancel, locks Escape, and lets Back leave without asking while createNews is running", async () => {
    const user = userEvent.setup()
    const deferredCreate = createDeferred<{ data: Record<string, never> }>()
    mocks.uploadNewsImage.mockResolvedValueOnce("https://example.test/uploaded.png")
    mocks.createNews.mockImplementationOnce(() => deferredCreate.promise)
    const { i18n, router, onClose, onSuccess } = await mountOnForm("en")

    try {
      await fillDraftAndStartUpload(user, i18n)
      await waitFor(() => expect(mocks.createNews).toHaveBeenCalledOnce())

      expect(screen.queryByRole("button", { name: "Cancel upload" })).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: i18n.t("common:buttons.cancel") })).toBeDisabled()

      await user.keyboard("{Escape}")
      expect(
        screen.getByRole("dialog", { name: i18n.t("news:dialogs.create.title") })
      ).toBeVisible()
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      window.history.back()
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/prev")
        expect(window.location.pathname).toBe("/prev")
      })
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      await act(async () => {
        deferredCreate.resolve({ data: {} })
      })
      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    } finally {
      await act(async () => {
        deferredCreate.resolve({ data: {} })
      })
    }
  })
})
