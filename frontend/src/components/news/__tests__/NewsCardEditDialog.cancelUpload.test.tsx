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
import { AxiosHeaders, CanceledError, type AxiosResponse } from "axios"
import { useState } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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

import api from "@/api/client"
import { NewsCardEditDialog, type NewsEditData } from "@/components/news/NewsCardEditDialog"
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

const initialData: NewsEditData = {
  title: "Student council update",
  content: "Applications close at the end of the month.",
  title_en: "Student council update",
  content_en: "Applications close at the end of the month.",
  image_url: "",
  version: "v1",
}

let previousUrl = "/"
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | null = null
let activeQueryClient: QueryClient | null = null

function makeAxiosResponse<T>(data: T): AxiosResponse<T> {
  return {
    data,
    status: 200,
    statusText: "OK",
    headers: {},
    config: { headers: new AxiosHeaders() },
  }
}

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
  return new Promise<AxiosResponse<{ url: string }>>((_resolve, reject) => {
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
      <NewsCardEditDialog
        id="news-1"
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        initialData={initialData}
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
      <NewsCardEditDialog
        id="news-1"
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        initialData={initialData}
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
  await screen.findByRole("dialog", { name: i18n.t("news:dialogs.edit.title") })

  return { i18n, router, onClose, onSuccess }
}

const titleInput = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByLabelText(`${i18n.t("news:form.title")}*`)

const textInput = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByLabelText(`${i18n.t("news:form.text")}*`)

const saveButton = (i18n: ReturnType<typeof createI18nInstance>) =>
  screen.getByRole("button", { name: i18n.t("common:buttons.save") })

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

async function editDraftAndStartUpload(
  user: ReturnType<typeof userEvent.setup>,
  i18n: ReturnType<typeof createI18nInstance>,
  expectUploadStarted: () => void
) {
  await user.type(titleInput(i18n), " updated")
  await user.type(textInput(i18n), " More details.")
  await user.upload(getFileInput(), new File(["image"], "cover.png", { type: "image/png" }))
  expect(screen.getByRole("img", { name: i18n.t("news:alt.preview") })).toHaveAttribute(
    "src",
    "blob:card-cover"
  )
  await waitFor(() => expect(saveButton(i18n)).toBeEnabled())
  await user.click(saveButton(i18n))
  await waitFor(expectUploadStarted)
  return {
    updatedTitle: `${initialData.title} updated`,
    updatedContent: `${initialData.content} More details.`,
  }
}

beforeEach(() => {
  previousUrl = window.location.pathname + window.location.search + window.location.hash
  previousState = window.history.state
  useAuthStore.setState({ user: testUser })
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:card-cover")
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

describe("NewsCardEditDialog upload cancel", () => {
  it.each(LOCALES)(
    "cancels an in-flight upload in $language without patching or losing edits and allows resubmit",
    async ({ language, cancelUploadLabel }) => {
      const user = userEvent.setup()
      const capture = createSignalCapture()
      const postSpy = vi
        .spyOn(api, "post")
        .mockImplementationOnce((_url, _data, config) =>
          createAbortablePendingUpload(capture.record(config?.signal))
        )
      const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce(makeAxiosResponse({}))
      const { i18n, onClose, onSuccess } = renderDialog(language)

      const { updatedTitle, updatedContent } = await editDraftAndStartUpload(user, i18n, () =>
        expect(postSpy).toHaveBeenCalledOnce()
      )
      expect(capture.signal).toBeInstanceOf(AbortSignal)
      expect(capture.signal?.aborted).toBe(false)

      await user.click(screen.getByRole("button", { name: cancelUploadLabel }))

      expect(capture.signal?.aborted).toBe(true)
      expect(patchSpy).not.toHaveBeenCalled()
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: cancelUploadLabel })).not.toBeInTheDocument()
      )
      await waitFor(() => expect(saveButton(i18n)).toBeEnabled())
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(titleInput(i18n)).toHaveValue(updatedTitle)
      expect(textInput(i18n)).toHaveValue(updatedContent)
      expect(screen.getByRole("img", { name: i18n.t("news:alt.preview") })).toHaveAttribute(
        "src",
        "blob:card-cover"
      )

      postSpy.mockResolvedValueOnce(makeAxiosResponse({ url: "https://example.test/retried.png" }))
      await user.click(saveButton(i18n))

      await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(patchSpy).toHaveBeenCalledOnce())
      expect(patchSpy).toHaveBeenCalledWith(
        "/news/news-1",
        expect.objectContaining({
          title: updatedTitle,
          content: updatedContent,
          image_url: "https://example.test/retried.png",
        }),
        { headers: { "If-Match": '"v1"' } }
      )
      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("does not patch news or show an error when the upload resolves just before abort", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    const deferredUpload = createDeferred<AxiosResponse<{ url: string }>>()
    const postSpy = vi.spyOn(api, "post").mockImplementationOnce((_url, _data, config) => {
      const recorded = capture.record(config?.signal)
      recorded?.addEventListener(
        "abort",
        () => deferredUpload.resolve(makeAxiosResponse({ url: "https://example.test/late.png" })),
        { once: true }
      )
      return deferredUpload.promise
    })
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce(makeAxiosResponse({}))
    const { i18n } = renderDialog("en")

    await editDraftAndStartUpload(user, i18n, () => expect(postSpy).toHaveBeenCalledOnce())
    expect(capture.signal).toBeInstanceOf(AbortSignal)

    await user.click(screen.getByRole("button", { name: "Cancel upload" }))

    expect(capture.signal?.aborted).toBe(true)
    await act(async () => {
      await deferredUpload.promise
    })
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Cancel upload" })).not.toBeInTheDocument()
    )
    await waitFor(() => expect(saveButton(i18n)).toBeEnabled())
    expect(patchSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each(CLOSE_WAYS)(
    "asks before discarding on %s while uploading, keeping or aborting based on choice",
    async (way) => {
      const user = userEvent.setup()
      const capture = createSignalCapture()
      const postSpy = vi
        .spyOn(api, "post")
        .mockImplementationOnce((_url, _data, config) =>
          createAbortablePendingUpload(capture.record(config?.signal))
        )
      const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce(makeAxiosResponse({}))
      const { i18n, onClose } = renderDialog("en")

      await editDraftAndStartUpload(user, i18n, () => expect(postSpy).toHaveBeenCalledOnce())
      expect(capture.signal).toBeInstanceOf(AbortSignal)
      expect(screen.getByRole("button", { name: "Cancel upload" })).toBeInTheDocument()

      await closeBy(user, i18n, way)
      await screen.findByRole("dialog", { name: i18n.t("common:dialogs.unsavedChanges.title") })
      expect(capture.signal?.aborted).toBe(false)
      expect(onClose).not.toHaveBeenCalled()

      await user.click(screen.getByRole("button", { name: i18n.t("common:buttons.keepEditing") }))
      await screen.findByRole("dialog", { name: i18n.t("news:dialogs.edit.title") })
      expect(capture.signal?.aborted).toBe(false)
      expect(screen.getByRole("button", { name: "Cancel upload" })).toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      await closeBy(user, i18n, way)
      await screen.findByRole("dialog", { name: i18n.t("common:dialogs.unsavedChanges.title") })
      await user.click(
        screen.getByRole("button", { name: i18n.t("common:buttons.discardChanges") })
      )

      await waitFor(() => expect(capture.signal?.aborted).toBe(true))
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
      expect(patchSpy).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("asks before discarding on Back navigation while uploading and aborts before returning to /prev", async () => {
    const user = userEvent.setup()
    const capture = createSignalCapture()
    const postSpy = vi
      .spyOn(api, "post")
      .mockImplementationOnce((_url, _data, config) =>
        createAbortablePendingUpload(capture.record(config?.signal))
      )
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce(makeAxiosResponse({}))
    const { i18n, router, onClose } = await mountOnForm("en")

    await editDraftAndStartUpload(user, i18n, () => expect(postSpy).toHaveBeenCalledOnce())
    expect(capture.signal).toBeInstanceOf(AbortSignal)
    expect(screen.getByRole("button", { name: "Cancel upload" })).toBeInTheDocument()

    window.history.back()
    await screen.findByRole("dialog", { name: i18n.t("common:dialogs.unsavedChanges.title") })
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    expect(capture.signal?.aborted).toBe(false)
    expect(onClose).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: i18n.t("common:buttons.discardChanges") }))

    await waitFor(() => expect(capture.signal?.aborted).toBe(true))
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/prev")
      expect(window.location.pathname).toBe("/prev")
    })
    expect(onClose).toHaveBeenCalledOnce()
    expect(patchSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("hides Cancel upload, disables Cancel, ignores Escape, and lets Back leave without asking while api.patch is running", async () => {
    const user = userEvent.setup()
    const deferredPatch = createDeferred<AxiosResponse<Record<string, never>>>()
    const postSpy = vi
      .spyOn(api, "post")
      .mockResolvedValueOnce(makeAxiosResponse({ url: "https://example.test/cover.png" }))
    const patchSpy = vi.spyOn(api, "patch").mockImplementationOnce(() => deferredPatch.promise)
    const { i18n, router, onClose, onSuccess } = await mountOnForm("en")

    try {
      await editDraftAndStartUpload(user, i18n, () => expect(postSpy).toHaveBeenCalledOnce())
      await waitFor(() => expect(patchSpy).toHaveBeenCalledOnce())

      expect(screen.queryByRole("button", { name: "Cancel upload" })).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: i18n.t("common:buttons.cancel") })).toBeDisabled()

      await user.keyboard("{Escape}")
      expect(screen.getByRole("dialog", { name: i18n.t("news:dialogs.edit.title") })).toBeVisible()
      expect(
        screen.queryByRole("dialog", { name: i18n.t("common:dialogs.unsavedChanges.title") })
      ).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      window.history.back()
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/prev")
        expect(window.location.pathname).toBe("/prev")
      })
      expect(
        screen.queryByRole("dialog", { name: i18n.t("common:dialogs.unsavedChanges.title") })
      ).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      await act(async () => {
        deferredPatch.resolve(makeAxiosResponse({}))
      })
      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    } finally {
      await act(async () => {
        deferredPatch.resolve(makeAxiosResponse({}))
      })
    }
  })

  it("dismisses an open discard prompt once upload finishes and api.patch starts", async () => {
    const user = userEvent.setup()
    const deferredUpload = createDeferred<AxiosResponse<{ url: string }>>()
    const deferredPatch = createDeferred<AxiosResponse<Record<string, never>>>()
    const postSpy = vi.spyOn(api, "post").mockImplementationOnce(() => deferredUpload.promise)
    const patchSpy = vi.spyOn(api, "patch").mockImplementationOnce(() => deferredPatch.promise)
    const { i18n, onClose, onSuccess } = await mountOnForm("en")

    try {
      await editDraftAndStartUpload(user, i18n, () => expect(postSpy).toHaveBeenCalledOnce())
      await user.keyboard("{Escape}")
      await screen.findByRole("dialog", { name: i18n.t("common:dialogs.unsavedChanges.title") })

      await act(async () => {
        deferredUpload.resolve(makeAxiosResponse({ url: "https://example.test/cover.png" }))
      })
      await waitFor(() => expect(patchSpy).toHaveBeenCalledOnce())

      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: i18n.t("common:dialogs.unsavedChanges.title") })
        ).not.toBeInTheDocument()
      )
      expect(screen.getByRole("dialog", { name: i18n.t("news:dialogs.edit.title") })).toBeVisible()
      expect(onClose).not.toHaveBeenCalled()

      await act(async () => {
        deferredPatch.resolve(makeAxiosResponse({}))
      })
      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    } finally {
      await act(async () => {
        deferredUpload.resolve(makeAxiosResponse({ url: "https://example.test/cover.png" }))
        deferredPatch.resolve(makeAxiosResponse({}))
      })
    }
  })
})
