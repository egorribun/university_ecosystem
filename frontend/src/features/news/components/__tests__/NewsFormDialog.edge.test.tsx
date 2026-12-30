import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetEtagCache } from "@/api/client"
import { etagCache, responseCache } from "@/api/interceptors/etagCache"
import type { NewsItem } from "@/api/news"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { createLazyI18n, type NamespaceMap } from "@/tests/helpers/lazyI18n"
import { deferred } from "@/tests/helpers/testHarness"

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

function makeAxiosResponseError(data: unknown, status = 400): AxiosError {
  const config: InternalAxiosRequestConfig = {
    headers: new AxiosHeaders(),
  }
  return new AxiosError("Request failed", "ERR_BAD_RESPONSE", config, undefined, {
    data,
    status,
    statusText: "Bad Request",
    headers: {},
    config,
  })
}

function makeCreatedNewsResponse(): { data: NewsItem } {
  return {
    data: {
      id: "123e4567-e89b-12d3-a456-426614174000",
      title: "Published title",
      content: "Published content",
      created_at: "2026-01-15T10:00:00.000Z",
      image_url_optimized: null,
      likes_count: 0,
      comments_count: 0,
      is_liked: false,
    },
  }
}

const activeClients: QueryClient[] = []

function renderDialog(
  overrides: Partial<Parameters<typeof NewsFormDialog>[0]> = {},
  i18nOptions?: {
    bundles?: NamespaceMap
    returnNull?: boolean
  }
) {
  const queryClient = new QueryClient()
  activeClients.push(queryClient)
  const i18n = createLazyI18n(i18nOptions?.bundles ?? { news: enNews, common: enCommon }, {
    returnNull: i18nOptions?.returnNull ?? false,
  })
  const props: Parameters<typeof NewsFormDialog>[0] = {
    open: true,
    onClose: vi.fn(),
    ...overrides,
  }

  const wrap = (nextProps: Parameters<typeof NewsFormDialog>[0]) => (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <NewsFormDialog {...nextProps} />
      </I18nextProvider>
    </QueryClientProvider>
  )

  const view = render(wrap(props))

  return {
    ...view,
    props,
    queryClient,
    rerenderWithProps: (nextOverrides: Partial<Parameters<typeof NewsFormDialog>[0]>) => {
      view.rerender(wrap({ ...props, ...nextOverrides }))
    },
  }
}

describe("NewsFormDialog edge behaviors", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The real upload always answers with a promise; no address leaves the image out.
    apiMocks.uploadNewsImage.mockResolvedValue(undefined)
    resetEtagCache()
  })

  afterEach(() => {
    cleanup()
    for (const client of activeClients.splice(0)) {
      client.clear()
    }
    resetEtagCache()
    vi.restoreAllMocks()
  })

  it("lazily loads news and common namespaces, exposes dialog description, and marks only required fields", () => {
    renderDialog()

    const dialog = screen.getByRole("dialog", { name: enNews.dialogs.create.title })
    expect(dialog).toHaveAccessibleDescription(enNews.dialogs.create.title)
    expect(screen.getByText(enNews.form.image)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.buttons.cancel })).toBeEnabled()
    expect(screen.getByRole("button", { name: enCommon.buttons.uploadPhoto })).toBeEnabled()
    expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeDisabled()

    const titleLabel = document.querySelector<HTMLLabelElement>('label[for="news-title"]')
    const contentLabel = document.querySelector<HTMLLabelElement>('label[for="news-content"]')
    const titleEnLabel = document.querySelector<HTMLLabelElement>('label[for="news-title-en"]')
    const contentEnLabel = document.querySelector<HTMLLabelElement>('label[for="news-content-en"]')

    expect(titleLabel?.textContent).toBe(`${enNews.form.title}*`)
    expect(contentLabel?.textContent).toBe(`${enNews.form.content}*`)
    expect(titleEnLabel?.textContent).toBe(enNews.form.title_en)
    expect(contentEnLabel?.textContent).toBe(enNews.form.content_en)
  })

  it("falls back to empty label strings when translations return null", () => {
    renderDialog(
      {},
      {
        bundles: {
          news: {
            form: {
              title: null,
              content: null,
              title_en: null,
              content_en: null,
            },
          },
          common: {},
        },
        returnNull: true,
      }
    )

    expect(document.querySelector('label[for="news-title"]')?.textContent).toBe("*")
    expect(document.querySelector('label[for="news-content"]')?.textContent).toBe("*")
    expect(document.querySelector('label[for="news-title-en"]')?.textContent).toBe("")
    expect(document.querySelector('label[for="news-content-en"]')?.textContent).toBe("")
  })

  it("links every field validation alert through accessible descriptions", async () => {
    // The picker only offers the accepted formats, but "All files" gets past it.
    const user = userEvent.setup({ applyAccept: false })
    renderDialog()

    const form = document.querySelector("form")
    expect(form).not.toBeNull()
    fireEvent.submit(form!)

    const titleError = await screen.findByText(enNews.form.validation.titleRequired)
    expect(titleError).toHaveAttribute("role", "alert")

    const titleInput = screen.getByLabelText(/^Title(?! \()/i)
    const contentInput = screen.getByLabelText(/^News text(?! \()/i)
    expect(titleInput).toHaveAccessibleDescription(enNews.form.validation.titleRequired)
    expect(contentInput).toHaveAccessibleDescription(enNews.form.validation.contentRequired)

    const titleEnInput = screen.getByLabelText(enNews.form.title_en)
    const contentEnInput = screen.getByLabelText(enNews.form.content_en)
    fireEvent.change(titleEnInput, { target: { value: "x".repeat(513) } })
    fireEvent.change(contentEnInput, { target: { value: "x".repeat(50_001) } })

    expect(await screen.findByText(enNews.form.validation.titleEnMaxLength)).toBeInTheDocument()
    expect(titleEnInput).toHaveAccessibleDescription(enNews.form.validation.titleEnMaxLength)
    expect(contentEnInput).toHaveAccessibleDescription(enNews.form.validation.contentEnMaxLength)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    await user.upload(fileInput!, new File(["gif"], "cover.gif", { type: "image/gif" }))

    expect(await screen.findByText(enNews.form.validation.imageFormats)).toBeInTheDocument()
    const uploadButton = screen.getByRole("button", { name: enCommon.buttons.changePhoto })
    expect(uploadButton).toHaveAccessibleDescription(enNews.form.validation.imageFormats)
    expect(fileInput!).toHaveAccessibleDescription(enNews.form.validation.imageFormats)
  })

  it("preserves cover preview on cancelled file pick, revokes blob URLs on replace/reopen/unmount, and resets draft state on reopen", async () => {
    const user = userEvent.setup()
    let urlCounter = 0
    const createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:cover-${++urlCounter}`)
    const revokeObjectURLSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    apiMocks.createNews.mockRejectedValueOnce(new Error("Temporary save error"))

    const { rerenderWithProps, unmount } = renderDialog()

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()

    await user.upload(fileInput!, new File([PNG_BYTES], "first.png", { type: "image/png" }))
    await waitFor(() => expect(createObjectURLSpy).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByRole("img", { name: enNews.alt.newCover })).toHaveAttribute(
        "src",
        "blob:cover-1"
      )
    )
    expect(screen.getByRole("button", { name: enCommon.buttons.changePhoto })).toBeInTheDocument()
    expect(revokeObjectURLSpy).not.toHaveBeenCalled()

    // Cancelling the native file picker yields an empty FileList and must preserve the existing image.
    fireEvent.change(fileInput!, { target: { files: [] } })
    expect(screen.getByRole("img", { name: enNews.alt.newCover })).toHaveAttribute(
      "src",
      "blob:cover-1"
    )
    expect(screen.getByRole("button", { name: enCommon.buttons.changePhoto })).toBeInTheDocument()
    expect(revokeObjectURLSpy).not.toHaveBeenCalled()

    // Selecting a replacement cover revokes the previous object URL.
    await user.upload(fileInput!, new File([PNG_BYTES], "second.png", { type: "image/png" }))
    await waitFor(() =>
      expect(screen.getByRole("img", { name: enNews.alt.newCover })).toHaveAttribute(
        "src",
        "blob:cover-2"
      )
    )
    await waitFor(() => expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:cover-1"))

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Unsaved draft")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Unsaved content")
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Temporary save error")

    // Closing keeps the reset deferred until the dialog reopens or unmounts.
    rerenderWithProps({ open: false })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(revokeObjectURLSpy).not.toHaveBeenCalledWith("blob:cover-2")

    // Reopening resets fields, clears previous submit errors, clears preview, and revokes the stale URL.
    rerenderWithProps({ open: true })
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:cover-2")
    expect(screen.getByLabelText(/^Title(?! \()/i)).toHaveValue("")
    expect(screen.getByLabelText(/^News text(?! \()/i)).toHaveValue("")
    expect(screen.queryByRole("img", { name: enNews.alt.newCover })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.buttons.uploadPhoto })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeDisabled()
    })

    // Submitting right after reopen validates empty strings against required rules.
    const reopenedForm = document.querySelector("form")
    expect(reopenedForm).not.toBeNull()
    fireEvent.submit(reopenedForm!)
    expect(await screen.findByText(enNews.form.validation.titleRequired)).toBeInTheDocument()
    expect(screen.getByText(enNews.form.validation.contentRequired)).toBeInTheDocument()

    // Unmounting revokes the active preview URL.
    const reopenedFileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(reopenedFileInput).not.toBeNull()
    await user.upload(reopenedFileInput!, new File([PNG_BYTES], "third.png", { type: "image/png" }))
    await waitFor(() =>
      expect(screen.getByRole("img", { name: enNews.alt.newCover })).toHaveAttribute(
        "src",
        "blob:cover-3"
      )
    )
    unmount()
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:cover-3")
  })

  it("clears previous submit error and disables submit with publishing status while in flight, then clears ETag caches on success", async () => {
    const user = userEvent.setup()
    etagCache.set("/api/v1/news", '"v1"')
    responseCache.set("/api/v1/news", { data: [], hmac: "example-value", ts: Date.now() })

    let resolveSecondAttempt: ((value: { data: NewsItem }) => void) | undefined
    apiMocks.createNews.mockRejectedValueOnce(new Error("Initial failure")).mockImplementationOnce(
      () =>
        new Promise<{ data: NewsItem }>((resolve) => {
          resolveSecondAttempt = resolve
        })
    )

    const { props } = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Campus announcement")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Details of the announcement.")

    const publishButton = screen.getByRole("button", { name: enNews.actions.publish })
    await waitFor(() => expect(publishButton).toBeEnabled())
    await user.click(publishButton)
    expect(await screen.findByRole("alert")).toHaveTextContent("Initial failure")

    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))

    const publishingButton = await screen.findByRole("button", {
      name: enCommon.statuses.publishing,
    })
    expect(publishingButton).toHaveAttribute("aria-disabled", "true")
    expect(screen.getByRole("button", { name: enCommon.buttons.cancel })).toBeDisabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    resolveSecondAttempt?.(makeCreatedNewsResponse())

    await waitFor(() => {
      expect(props.onClose).toHaveBeenCalledTimes(1)
    })
    expect(apiMocks.createNews).toHaveBeenLastCalledWith({
      title: "Campus announcement",
      content: "Details of the announcement.",
      image_url: undefined,
      title_en: undefined,
      content_en: undefined,
    })
    expect(etagCache.get("/api/v1/news")).toBeUndefined()
    expect(responseCache.get("/api/v1/news")).toBeUndefined()
  })

  it("aborts publishing and displays an error alert when cover image upload fails", async () => {
    const user = userEvent.setup()
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:upload-error")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    apiMocks.uploadNewsImage.mockRejectedValueOnce(new Error("Cover upload failed"))

    const { props } = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "News with cover")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Story body")
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    await user.upload(fileInput!, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    await waitFor(() => expect(createObjectURLSpy).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))

    expect(await screen.findByRole("alert")).toHaveTextContent("Cover upload failed")
    expect(apiMocks.uploadNewsImage).toHaveBeenCalledTimes(1)
    expect(apiMocks.createNews).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: "whitespace-only Axios string response",
      rejection: () => makeAxiosResponseError("   "),
      expectedAlert: enNews.notifications.savedError,
    },
    {
      name: "null Axios response body",
      rejection: () => makeAxiosResponseError(null, 500),
      expectedAlert: enNews.notifications.savedError,
    },
    {
      name: "callable non-object Axios response body carrying a detail field",
      rejection: () =>
        makeAxiosResponseError(Object.assign(() => undefined, { detail: "Callable detail" })),
      expectedAlert: enNews.notifications.savedError,
    },
    {
      name: "blank Axios detail string falling back to message",
      rejection: () =>
        makeAxiosResponseError({ detail: "   ", message: "Message after blank detail" }),
      expectedAlert: "Message after blank detail",
    },
    {
      name: "Error with whitespace-only message",
      rejection: () => new Error("   "),
      expectedAlert: enNews.notifications.savedError,
    },
    {
      name: "Error instance with undefined message property",
      rejection: () => {
        const error = new Error("initial")
        Object.defineProperty(error, "message", { value: undefined, configurable: true })
        return error
      },
      expectedAlert: enNews.notifications.savedError,
    },
  ])("resolves $name safely", async ({ rejection, expectedAlert }) => {
    const user = userEvent.setup()
    apiMocks.createNews.mockRejectedValueOnce(rejection())
    const { props } = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Error probe")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Body text")
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))

    expect(await screen.findByRole("alert")).toHaveTextContent(expectedAlert)
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("resets all fields, cover picker label, and publish state on reopen and submits without defaultValues", async () => {
    const user = userEvent.setup()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:reopen-pin")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    apiMocks.createNews.mockResolvedValueOnce(makeCreatedNewsResponse())

    const { props, rerenderWithProps } = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Draft title")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Draft content")
    await user.type(screen.getByLabelText(enNews.form.title_en), "Draft title EN")
    await user.type(screen.getByLabelText(enNews.form.content_en), "Draft content EN")
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    await user.upload(fileInput!, new File([PNG_BYTES], "cover.png", { type: "image/png" }))

    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    expect(await screen.findByRole("img", { name: enNews.alt.newCover })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.buttons.changePhoto })).toBeInTheDocument()

    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })

    expect(screen.getByLabelText(/^Title(?! \()/i)).toHaveValue("")
    expect(screen.getByLabelText(/^News text(?! \()/i)).toHaveValue("")
    expect(screen.getByLabelText(enNews.form.title_en)).toHaveValue("")
    expect(screen.getByLabelText(enNews.form.content_en)).toHaveValue("")
    expect(screen.queryByRole("img", { name: enNews.alt.newCover })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.buttons.uploadPhoto })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeDisabled()
    })

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Published title")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Published content")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))

    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1))
    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(apiMocks.createNews).toHaveBeenCalledWith({
      title: "Published title",
      content: "Published content",
      image_url: undefined,
      title_en: undefined,
      content_en: undefined,
    })
  })

  it("allows submitting immediately after closing and reopening while an earlier submission is pending", async () => {
    const user = userEvent.setup()
    const firstSubmission = deferred<{ data: NewsItem }>()
    apiMocks.createNews
      .mockImplementationOnce(() => firstSubmission.promise)
      .mockResolvedValueOnce(makeCreatedNewsResponse())

    const { props, rerenderWithProps } = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Initial draft")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Initial body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(1))

    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Replacement draft")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Replacement body")
    const publishButton = screen.getByRole("button", { name: enNews.actions.publish })
    await waitFor(() => expect(publishButton).toBeEnabled())
    await user.click(publishButton)

    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1))

    await act(async () => {
      firstSubmission.resolve(makeCreatedNewsResponse())
      await firstSubmission.promise
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it("refreshes cache and list without closing when a stale same-session submission resolves after closing and reopening", async () => {
    const user = userEvent.setup()
    const firstSubmission = deferred<{ data: NewsItem }>()
    apiMocks.createNews.mockImplementationOnce(() => firstSubmission.promise)
    etagCache.set("/api/v1/news", '"v1"')

    const { props, queryClient, rerenderWithProps } = renderDialog()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Pending draft")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(1))

    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })

    await act(async () => {
      firstSubmission.resolve(makeCreatedNewsResponse())
      await firstSubmission.promise
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(props.onClose).not.toHaveBeenCalled()
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["news", "list"] })
    expect(etagCache.get("/api/v1/news")).toBeUndefined()
  })

  it("ignores a stale submission that rejects after closing and reopening", async () => {
    const user = userEvent.setup()
    const firstSubmission = deferred<{ data: NewsItem }>()
    apiMocks.createNews.mockImplementationOnce(() => firstSubmission.promise)

    const { props, rerenderWithProps } = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Pending failure")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(1))

    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })

    const settled = firstSubmission.promise.catch(() => undefined)
    await act(async () => {
      firstSubmission.reject(new Error("Stale failure"))
      await settled
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("refreshes cache and list without closing on same-session resolution after unmount and ignores rejection", async () => {
    const user = userEvent.setup()
    const resolvedAfterUnmount = deferred<{ data: NewsItem }>()
    apiMocks.createNews.mockImplementationOnce(() => resolvedAfterUnmount.promise)
    etagCache.set("/api/v1/news", '"v1"')

    const first = renderDialog()
    const invalidateQueries = vi.spyOn(first.queryClient, "invalidateQueries")

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Unmount resolve")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(1))

    first.unmount()
    await act(async () => {
      resolvedAfterUnmount.resolve(makeCreatedNewsResponse())
      await resolvedAfterUnmount.promise
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(first.props.onClose).not.toHaveBeenCalled()
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["news", "list"] })
    expect(etagCache.get("/api/v1/news")).toBeUndefined()

    const rejectedAfterUnmount = deferred<{ data: NewsItem }>()
    apiMocks.createNews.mockImplementationOnce(() => rejectedAfterUnmount.promise)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const second = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Unmount reject")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(2))

    second.unmount()
    const settled = rejectedAfterUnmount.promise.catch(() => undefined)
    await act(async () => {
      rejectedAfterUnmount.reject(new Error("Unmounted failure"))
      await settled
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(second.props.onClose).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
  })

  it("ignores a submission that resolves after the session epoch changes", async () => {
    const user = userEvent.setup()
    const pendingSubmission = deferred<{ data: NewsItem }>()
    apiMocks.createNews.mockImplementationOnce(() => pendingSubmission.promise)
    etagCache.set("/api/v1/news", '"v1"')

    const { props, queryClient } = renderDialog()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Cross-session resolve")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(1))

    invalidateSessionEpoch()

    await act(async () => {
      pendingSubmission.resolve(makeCreatedNewsResponse())
      await pendingSubmission.promise
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(props.onClose).not.toHaveBeenCalled()
    expect(invalidateQueries).not.toHaveBeenCalled()
    expect(etagCache.get("/api/v1/news")).toBe('"v1"')
  })

  it("ignores a submission that rejects after the session epoch changes", async () => {
    const user = userEvent.setup()
    const pendingSubmission = deferred<{ data: NewsItem }>()
    apiMocks.createNews.mockImplementationOnce(() => pendingSubmission.promise)

    const { props } = renderDialog()

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Cross-session reject")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.createNews).toHaveBeenCalledTimes(1))

    invalidateSessionEpoch()

    const settled = pendingSubmission.promise.catch(() => undefined)
    await act(async () => {
      pendingSubmission.reject(new Error("Cross-session failure"))
      await settled
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("does not create news when an upload resolves after the session epoch changes", async () => {
    const user = userEvent.setup()
    const pendingUpload = deferred<string>()
    apiMocks.uploadNewsImage.mockImplementationOnce(() => pendingUpload.promise)

    renderDialog()
    const fileInput = document.querySelector('input[type="file"][name="image"]') as HTMLInputElement
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Cross-session upload")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await user.upload(fileInput, file)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: enNews.actions.publish }))
    await waitFor(() => expect(apiMocks.uploadNewsImage).toHaveBeenCalledTimes(1))

    invalidateSessionEpoch()

    await act(async () => {
      pendingUpload.resolve("https://cdn.example.com/cover.png")
      await pendingUpload.promise
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(apiMocks.createNews).not.toHaveBeenCalled()
  })

  const makePendingPngFile = () => {
    const headerBuffer = deferred<ArrayBuffer>()
    const file = new File([PNG_BYTES], "pending.png", { type: "image/png" })
    const realSlice = file.slice.bind(file)
    const sliceSpy = vi.spyOn(file, "slice").mockImplementation((start, end, contentType) => {
      const slice = realSlice(start, end, contentType)
      vi.spyOn(slice, "arrayBuffer").mockReturnValueOnce(headerBuffer.promise)
      return slice
    })
    const resolveValidHeader = () => {
      const buffer = new ArrayBuffer(PNG_BYTES.byteLength)
      new Uint8Array(buffer).set(PNG_BYTES)
      headerBuffer.resolve(buffer)
    }
    return { file, sliceSpy, headerBuffer, resolveValidHeader }
  }

  it("does not upload or create news when closed and reopened during async image validation on submit", async () => {
    const user = userEvent.setup()
    const { file, sliceSpy, headerBuffer, resolveValidHeader } = makePendingPngFile()

    const { rerenderWithProps } = renderDialog()
    const fileInput = document.querySelector('input[type="file"][name="image"]') as HTMLInputElement

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Reopen during validation")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.upload(fileInput, file)
    await waitFor(() => expect(sliceSpy).toHaveBeenCalledTimes(1))

    const form = document.getElementById("news-form")
    if (!form) throw new Error("Expected news form")
    fireEvent.submit(form)

    rerenderWithProps({ open: false })
    rerenderWithProps({ open: true })

    await act(async () => {
      resolveValidHeader()
      await headerBuffer.promise
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
    })

    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(apiMocks.createNews).not.toHaveBeenCalled()
  })

  it("does not upload or create news when the session epoch changes during async image validation on submit", async () => {
    const user = userEvent.setup()
    const { file, sliceSpy, headerBuffer, resolveValidHeader } = makePendingPngFile()

    renderDialog()
    const fileInput = document.querySelector('input[type="file"][name="image"]') as HTMLInputElement

    await user.type(screen.getByLabelText(/^Title(?! \()/i), "Session change during validation")
    await user.type(screen.getByLabelText(/^News text(?! \()/i), "Pending body")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: enNews.actions.publish })).toBeEnabled()
    )
    await user.upload(fileInput, file)
    await waitFor(() => expect(sliceSpy).toHaveBeenCalledTimes(1))

    const form = document.getElementById("news-form")
    if (!form) throw new Error("Expected news form")
    fireEvent.submit(form)

    invalidateSessionEpoch()

    await act(async () => {
      resolveValidHeader()
      await headerBuffer.promise
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
    })

    expect(apiMocks.uploadNewsImage).not.toHaveBeenCalled()
    expect(apiMocks.createNews).not.toHaveBeenCalled()
  })
})
