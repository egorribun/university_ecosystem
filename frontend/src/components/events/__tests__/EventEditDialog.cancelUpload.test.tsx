import { createContext, useContext, useMemo, useState, type ReactElement } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type FocusTrapModule = typeof import("focus-trap")

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<FocusTrapModule>()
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

const mocks = vi.hoisted(() => ({
  uploadEventImage:
    vi.fn<(file: File, eventId?: string | number, signal?: AbortSignal) => Promise<string>>(),
  apiPost:
    vi.fn<
      (
        url: string,
        data?: unknown,
        config?: { signal?: AbortSignal }
      ) => Promise<{ data: { url: string } }>
    >(),
  apiPatch: vi.fn<(url: string, data?: unknown) => Promise<{ data: Record<string, never> }>>(),
  apiDelete: vi.fn<() => Promise<{ data: Record<string, never> }>>(),
  apiGet: vi.fn<() => Promise<{ data: unknown }>>(),
  logError: vi.fn(),
}))

vi.mock("@/api/events", () => ({
  uploadEventImage: mocks.uploadEventImage,
}))
vi.mock("@/api/client", () => ({
  default: {
    post: mocks.apiPost,
    patch: mocks.apiPatch,
    delete: mocks.apiDelete,
    get: mocks.apiGet,
  },
  resetEtagCache: vi.fn(),
  registerSigningKeyAccessor: vi.fn(),
}))
vi.mock("@/app/logger", () => ({
  logError: mocks.logError,
}))

import { EventDetailEditDialog } from "@/components/events/EventDetailEditDialog"
import { EventEditDialog } from "@/components/events/EventEditDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { useEventCardLogic } from "@/hooks/useEventCardLogic"
import { createI18nInstance } from "@/i18n/config"
import { editConflictError } from "@/tests/helpers/editConflictError"
import { useAuthStore } from "@/stores/useAuthStore"
import { eventFormDraft } from "@/utils/eventDraft"
import type { Event } from "@/types/Event"
import type { User } from "@/types/User"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

type Language = "en" | "ru"

const COPY: Record<
  Language,
  {
    editTitle: string
    titleLabel: string
    titleField: "title_en" | "title"
    updatedTitle: string
    save: string
    cancel: string
    cancelUpload: string
    previewAlt: string
    discardTitle: string
    discardDescription: string
    keepEditing: string
    discardChanges: string
    saveSuccess: string
  }
> = {
  en: {
    editTitle: "Edit event",
    titleLabel: "Title (English)",
    titleField: "title_en",
    updatedTitle: "Renamed workshop",
    save: "Save",
    cancel: "Cancel",
    cancelUpload: "Cancel upload",
    previewAlt: "Event image preview",
    discardTitle: "Discard your changes?",
    discardDescription: "You have unsaved changes. Do you want to discard them?",
    keepEditing: "Keep editing",
    discardChanges: "Discard changes",
    saveSuccess: "Changes saved",
  },
  ru: {
    editTitle: "Редактировать мероприятие",
    titleLabel: "Название",
    titleField: "title",
    updatedTitle: "Обновлённый семинар",
    save: "Сохранить",
    cancel: "Отмена",
    cancelUpload: "Отменить загрузку",
    previewAlt: "Предпросмотр изображения мероприятия",
    discardTitle: "Отменить изменения?",
    discardDescription: "Есть несохранённые изменения. Отменить их?",
    keepEditing: "Продолжить редактирование",
    discardChanges: "Отменить изменения",
    saveSuccess: "Изменения сохранены",
  },
}

const testUser: User = {
  id: "user-1",
  email: "student@university.edu",
  is_active: true,
}

const baseEvent: Event = {
  id: "evt-1",
  title: "Мастер-класс",
  title_en: "Workshop",
  description: "Описание",
  description_en: "Description",
  event_type: "Семинар",
  event_type_en: "Seminar",
  location: "ГУК-305",
  location_en: "Main Building",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  created_by: "u1",
  created_at: "2026-05-01T10:00:00Z",
  is_active: true,
  speaker: "Dr. Ivanova",
  image_url: "https://cdn.example/existing.png",
  image_url_optimized: null,
  version: "v1",
}

function createDeferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason?: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function getFileInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected image file input inside dialog")
  return input
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

let originalCreateObjectURL: PropertyDescriptor | undefined
let originalRevokeObjectURL: PropertyDescriptor | undefined
let blobCounter = 0

function stubObjectUrl() {
  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL")
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL")
  blobCounter = 0
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(() => {
      blobCounter += 1
      return `blob:preview-${blobCounter}`
    }),
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(() => undefined),
  })
}

function restoreObjectUrl() {
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, "createObjectURL", originalCreateObjectURL)
  } else {
    Reflect.deleteProperty(URL, "createObjectURL")
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectURL)
  } else {
    Reflect.deleteProperty(URL, "revokeObjectURL")
  }
}

interface HarnessConfig {
  mode: "detail" | "card"
  onClose?: () => void
  onSuccess?: (msg: string) => void
  onError?: (msg: string) => void
  onChange?: () => void
}

const HarnessContext = createContext<HarnessConfig>({ mode: "detail" })

function DetailEditHarness({
  onClose,
  onSuccess,
  onError,
}: {
  onClose?: () => void
  onSuccess?: (msg: string) => void
  onError?: (msg: string) => void
}): ReactElement {
  const [open, setOpen] = useState(true)
  return (
    <EventDetailEditDialog
      open={open}
      onClose={() => {
        setOpen(false)
        onClose?.()
      }}
      event={baseEvent}
      onSuccess={(msg) => onSuccess?.(msg)}
      onError={(msg) => onError?.(msg)}
    />
  )
}

function CardEditHarness({ onChange }: { onChange?: () => void }): ReactElement {
  const logic = useEventCardLogic({
    ...baseEvent,
    onChange,
  })
  const originalTimes = useMemo(
    () => ({ startsAt: logic.openedData.starts_at, endsAt: logic.openedData.ends_at }),
    [logic.openedData.starts_at, logic.openedData.ends_at]
  )

  return (
    <div>
      <button type="button" onClick={() => logic.setEditOpen(true)}>
        Edit event
      </button>
      <output data-testid="snackbar">{logic.snackbar}</output>
      <EventEditDialog
        open={logic.editOpen}
        onClose={() => logic.setEditOpen(false)}
        draft={logic.editData}
        openedDraft={logic.openedData}
        setDraft={logic.setEditData}
        onSave={(signal) => void logic.handleEdit(signal)}
        loading={logic.loading}
        imageLoading={logic.imageLoading}
        originalTimes={originalTimes}
        newImage={logic.newImage}
        setNewImage={logic.setNewImage}
        previewUrl={logic.previewUrl}
        conflict={logic.editConflict}
      />
    </div>
  )
}

function FormRouteComponent(): ReactElement {
  const config = useContext(HarnessContext)
  if (config.mode === "card") {
    return <CardEditHarness onChange={config.onChange} />
  }
  return (
    <DetailEditHarness
      onClose={config.onClose}
      onSuccess={config.onSuccess}
      onError={config.onError}
    />
  )
}

const rootRoute = createRootRoute({ component: Outlet })
const prevRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/prev",
  component: () => <div>Previous page</div>,
})
const formRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/form",
  component: FormRouteComponent,
})
const routeTree = rootRoute.addChildren([prevRoute, formRoute])

let previousUrl = ""
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | undefined

async function mountEditDialog(config: HarnessConfig, language: Language = "en") {
  window.history.replaceState(null, "", "/prev")
  const history = createBrowserHistory()
  activeHistory = history
  const router = createRouter({ routeTree, history })

  await router.load()
  router.history.push("/form", {})
  history.flush()
  await router.load()
  expect(router.state.location.pathname).toBe("/form")

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const i18n = createI18nInstance(language)
  const user = userEvent.setup()

  render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <CampusTimezoneProvider timeZone="America/New_York">
          <HarnessContext.Provider value={config}>
            <RouterProvider router={router} />
          </HarnessContext.Provider>
        </CampusTimezoneProvider>
      </QueryClientProvider>
    </I18nextProvider>
  )

  if (config.mode === "card") {
    await user.click(await screen.findByRole("button", { name: "Edit event" }))
  }
  await screen.findByRole("dialog", { name: COPY[language].editTitle })

  return { history, router, user }
}

async function editTitleAndPickImage(
  user: ReturnType<typeof userEvent.setup>,
  copy: (typeof COPY)[Language]
) {
  const titleInput = screen.getByLabelText(copy.titleLabel)
  await user.clear(titleInput)
  await user.type(titleInput, copy.updatedTitle)
  const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
  await user.upload(getFileInput(), file)
  expect(await screen.findByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")
  return file
}

/** The first save is refused: somebody else saved; pick a new image, then "Save my changes anyway". */
async function saveOverTheNewerVersion(user: ReturnType<typeof userEvent.setup>) {
  mocks.apiPatch.mockRejectedValueOnce(editConflictError())
  mocks.apiGet.mockResolvedValue({ data: { ...baseEvent, speaker: "Dr. Orlova", version: "v2" } })
  await user.click(screen.getByRole("button", { name: COPY.en.save }))
  await user.click(await screen.findByRole("button", { name: "Show the new version" }))
  await screen.findByRole("button", { name: "Save my changes anyway" })
  const retryFile = new File([PNG_BYTES], "retry.png", { type: "image/png" })
  await user.upload(getFileInput(), retryFile)
  await waitFor(() =>
    expect(screen.getByAltText(COPY.en.previewAlt)).toHaveAttribute("src", "blob:preview-2")
  )
  await user.click(await screen.findByRole("button", { name: "Save my changes anyway" }))
}

/** Nothing was sent after the cancelled upload, and the form still holds the work. */
function expectCancelledRetry() {
  expect(mocks.apiPatch).toHaveBeenCalledOnce()
  expect(screen.getByRole("dialog", { name: COPY.en.editTitle })).toBeInTheDocument()
  expect(screen.getByLabelText(COPY.en.titleLabel)).toHaveValue(COPY.en.updatedTitle)
  expect(screen.getByRole("button", { name: COPY.en.save })).toBeEnabled()
}

describe("EventDetailEditDialog upload cancellation", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    activeHistory = undefined
    stubObjectUrl()
    useAuthStore.setState({ user: testUser })
    mocks.uploadEventImage.mockReset()
    mocks.apiGet.mockReset()
    mocks.apiPost.mockReset()
    mocks.apiPatch.mockReset()
    mocks.apiDelete.mockReset()
    mocks.logError.mockReset()
    mocks.apiPatch.mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    cleanup()
    activeHistory?.destroy()
    activeHistory = undefined
    window.history.replaceState(previousState, "", previousUrl)
    useAuthStore.setState({ user: null })
    restoreObjectUrl()
  })

  it.each<Language>(["en", "ru"])(
    "cancels an in-flight upload in %s, keeps edits and preview, and allows resubmitting",
    async (language) => {
      const copy = COPY[language]
      const onClose = vi.fn()
      const onSuccess = vi.fn()
      const onError = vi.fn()
      let firstSignal: AbortSignal | undefined
      let secondSignal: AbortSignal | undefined
      const firstUpload = createDeferred<string>()
      mocks.uploadEventImage
        .mockImplementationOnce((_file, _eventId, signal) => {
          firstSignal = signal
          return firstUpload.promise
        })
        .mockImplementationOnce((_file, _eventId, signal) => {
          secondSignal = signal
          return Promise.resolve("https://cdn.example/retry.png")
        })

      const { user } = await mountEditDialog(
        { mode: "detail", onClose, onSuccess, onError },
        language
      )
      await editTitleAndPickImage(user, copy)
      await user.click(screen.getByRole("button", { name: copy.save }))
      await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

      await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
      await flushMicrotasks()

      expect(firstSignal).toBeInstanceOf(AbortSignal)
      expect(firstSignal?.aborted).toBe(true)
      expect(mocks.apiPatch).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
      expect(screen.getByLabelText(copy.titleLabel)).toHaveValue(copy.updatedTitle)
      expect(screen.getByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")
      expect(screen.queryByRole("button", { name: copy.cancelUpload })).not.toBeInTheDocument()

      const saveButton = screen.getByRole("button", { name: copy.save })
      expect(saveButton).toBeEnabled()
      await user.click(saveButton)

      await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(copy.saveSuccess))
      expect(secondSignal).toBeInstanceOf(AbortSignal)
      expect(secondSignal).not.toBe(firstSignal)
      expect(secondSignal?.aborted).toBe(false)
      expect(mocks.apiPatch).toHaveBeenCalledOnce()
      expect(mocks.apiPatch).toHaveBeenCalledWith(
        "/events/evt-1",
        {
          [copy.titleField]: copy.updatedTitle,
          image_url: "https://cdn.example/retry.png",
        },
        { headers: { "If-Match": '"v1"' }, params: { lang: language } }
      )
      expect(onError).not.toHaveBeenCalled()
      expect(onClose).toHaveBeenCalledOnce()
    }
  )

  it("does not patch or report an error when the upload resolves right as abort fires", async () => {
    const copy = COPY.en
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const onError = vi.fn()
    let capturedSignal: AbortSignal | undefined
    mocks.uploadEventImage.mockImplementationOnce(
      (_file, _eventId, signal) =>
        new Promise<string>((resolve) => {
          capturedSignal = signal
          signal?.addEventListener("abort", () => resolve("https://cdn.example/late.png"), {
            once: true,
          })
        })
    )

    const { user } = await mountEditDialog({ mode: "detail", onClose, onSuccess, onError })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
    await flushMicrotasks()

    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(true)
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
    expect(screen.getByLabelText(copy.titleLabel)).toHaveValue(copy.updatedTitle)
    expect(screen.getByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")
  })

  it("asks nothing on Escape during upload and keeps uploading", async () => {
    const copy = COPY.en
    const onClose = vi.fn()
    let capturedSignal: AbortSignal | undefined
    const pendingUpload = createDeferred<string>()
    mocks.uploadEventImage.mockImplementationOnce((_file, _eventId, signal) => {
      capturedSignal = signal
      return pendingUpload.promise
    })

    const { user } = await mountEditDialog({ mode: "detail", onClose })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: copy.cancel })).toBeDisabled()
    expect(screen.getByRole("button", { name: copy.cancelUpload })).toBeInTheDocument()
    expect(capturedSignal?.aborted).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("stays on the form on Back during upload, asking nothing", async () => {
    const copy = COPY.en
    const onClose = vi.fn()
    let capturedSignal: AbortSignal | undefined
    const pendingUpload = createDeferred<string>()
    mocks.uploadEventImage.mockImplementationOnce((_file, _eventId, signal) => {
      capturedSignal = signal
      return pendingUpload.promise
    })

    const { router, user } = await mountEditDialog({ mode: "detail", onClose })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true })
    )
    window.history.back()
    await popped

    await waitFor(() => expect(window.location.pathname).toBe("/form"))
    expect(router.state.location.pathname).toBe("/form")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(capturedSignal?.aborted).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("locks the dialog without Cancel upload once the upload finishes and patch is pending", async () => {
    const copy = COPY.en
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const pendingUpload = createDeferred<string>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    mocks.uploadEventImage.mockImplementationOnce(() => pendingUpload.promise)
    mocks.apiPatch.mockImplementationOnce(() => pendingPatch.promise)

    const { user } = await mountEditDialog({ mode: "detail", onClose, onSuccess, onError })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    await act(async () => {
      pendingUpload.resolve("https://cdn.example/uploaded.png")
    })
    await waitFor(() => expect(mocks.apiPatch).toHaveBeenCalledOnce())

    expect(screen.queryByRole("button", { name: copy.cancelUpload })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: copy.cancel })).toBeDisabled()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      pendingPatch.resolve({ data: {} })
    })
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(copy.saveSuccess))
    expect(onClose).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it("can cancel the upload of a save over the newer version", async () => {
    const onError = vi.fn()
    let retrySignal: AbortSignal | undefined
    mocks.uploadEventImage
      .mockImplementationOnce(() => Promise.resolve("https://cdn.example/first.png"))
      .mockImplementationOnce((_file, _eventId, signal) => {
        retrySignal = signal
        return createDeferred<string>().promise
      })
    const { user } = await mountEditDialog({ mode: "detail", onError })
    await editTitleAndPickImage(user, COPY.en)
    await saveOverTheNewerVersion(user)

    await user.click(await screen.findByRole("button", { name: COPY.en.cancelUpload }))
    await flushMicrotasks()

    expect(retrySignal?.aborted).toBe(true)
    expect(onError).not.toHaveBeenCalled()
    expectCancelledRetry()
  })
})

describe("EventEditDialog wired to useEventCardLogic upload cancellation", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    activeHistory = undefined
    stubObjectUrl()
    useAuthStore.setState({ user: testUser })
    mocks.uploadEventImage.mockReset()
    mocks.apiGet.mockReset()
    mocks.apiPost.mockReset()
    mocks.apiPatch.mockReset()
    mocks.apiDelete.mockReset()
    mocks.logError.mockReset()
    mocks.apiPatch.mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    cleanup()
    activeHistory?.destroy()
    activeHistory = undefined
    window.history.replaceState(previousState, "", previousUrl)
    useAuthStore.setState({ user: null })
    restoreObjectUrl()
  })

  it("cancels an in-flight upload, keeps edits and preview, shows no error snackbar, and releases the active save slot", async () => {
    const copy = COPY.en
    const onChange = vi.fn()
    let firstSignal: AbortSignal | undefined
    let secondSignal: AbortSignal | undefined
    const firstUpload = createDeferred<{ data: { url: string } }>()
    mocks.apiPost
      .mockImplementationOnce((_url, _data, config) => {
        firstSignal = config?.signal
        return firstUpload.promise
      })
      .mockImplementationOnce((_url, _data, config) => {
        secondSignal = config?.signal
        return Promise.resolve({ data: { url: "https://cdn.example/card-retry.png" } })
      })

    const { user } = await mountEditDialog({ mode: "card", onChange })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1))
    expect(mocks.apiPost.mock.calls[0]?.[0]).toBe("/events/upload_image")
    expect(mocks.apiPost.mock.calls[0]?.[1]).toBeInstanceOf(FormData)

    await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
    await flushMicrotasks()

    expect(firstSignal).toBeInstanceOf(AbortSignal)
    expect(firstSignal?.aborted).toBe(true)
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(screen.getByTestId("snackbar")).toHaveTextContent("")
    expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
    expect(screen.getByLabelText(copy.titleLabel)).toHaveValue(copy.updatedTitle)
    expect(screen.getByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")

    const saveButton = screen.getByRole("button", { name: copy.save })
    expect(saveButton).toBeEnabled()
    await user.click(saveButton)

    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(mocks.apiPatch).toHaveBeenCalledOnce())
    expect(secondSignal).toBeInstanceOf(AbortSignal)
    expect(secondSignal).not.toBe(firstSignal)
    expect(secondSignal?.aborted).toBe(false)
    expect(mocks.apiPatch).toHaveBeenCalledWith(
      "/events/evt-1",
      {
        title_en: copy.updatedTitle,
        image_url: "https://cdn.example/card-retry.png",
      },
      { headers: { "If-Match": '"v1"' } }
    )
    expect(onChange).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.getByTestId("snackbar")).toHaveTextContent(copy.saveSuccess)
  })

  it("does not patch or show an error snackbar when the upload resolves right as abort fires", async () => {
    const copy = COPY.en
    const onChange = vi.fn()
    let capturedSignal: AbortSignal | undefined
    mocks.apiPost.mockImplementationOnce(
      (_url, _data, config) =>
        new Promise<{ data: { url: string } }>((resolve) => {
          capturedSignal = config?.signal
          config?.signal?.addEventListener(
            "abort",
            () => resolve({ data: { url: "https://cdn.example/card-late.png" } }),
            { once: true }
          )
        })
    )

    const { user } = await mountEditDialog({ mode: "card", onChange })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1))

    await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
    await flushMicrotasks()

    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(true)
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByTestId("snackbar")).toHaveTextContent("")
    expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
    expect(screen.getByLabelText(copy.titleLabel)).toHaveValue(copy.updatedTitle)
    expect(screen.getByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")
  })

  it("asks nothing on Escape during upload and keeps uploading", async () => {
    const copy = COPY.en
    let capturedSignal: AbortSignal | undefined
    const pendingUpload = createDeferred<{ data: { url: string } }>()
    mocks.apiPost.mockImplementationOnce((_url, _data, config) => {
      capturedSignal = config?.signal
      return pendingUpload.promise
    })

    const { user } = await mountEditDialog({ mode: "card" })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1))

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: copy.cancelUpload })).toBeInTheDocument()
    expect(capturedSignal?.aborted).toBe(false)
  })

  it("locks the dialog without Cancel upload once the upload finishes and patch is pending", async () => {
    const copy = COPY.en
    const onChange = vi.fn()
    const pendingUpload = createDeferred<{ data: { url: string } }>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    mocks.apiPost.mockImplementationOnce(() => pendingUpload.promise)
    mocks.apiPatch.mockImplementationOnce(() => pendingPatch.promise)

    const { user } = await mountEditDialog({ mode: "card", onChange })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1))

    await act(async () => {
      pendingUpload.resolve({ data: { url: "https://cdn.example/uploaded.png" } })
    })
    await waitFor(() => expect(mocks.apiPatch).toHaveBeenCalledOnce())

    expect(screen.queryByRole("button", { name: copy.cancelUpload })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: copy.cancel })).toBeDisabled()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: copy.editTitle })).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()

    await act(async () => {
      pendingPatch.resolve({ data: {} })
    })
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(onChange).toHaveBeenCalledOnce()
    expect(screen.getByTestId("snackbar")).toHaveTextContent(copy.saveSuccess)
  })

  it("reports saveFailure when upload rejects without aborting", async () => {
    const copy = COPY.en
    const onChange = vi.fn()
    mocks.apiPost.mockRejectedValueOnce(new Error("network failure"))

    const { user } = await mountEditDialog({ mode: "card", onChange })
    await editTitleAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.save }))

    await waitFor(() =>
      expect(screen.getByTestId("snackbar")).toHaveTextContent("Couldn't save changes")
    )
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it("can cancel the upload of a save over the newer version", async () => {
    let retrySignal: AbortSignal | undefined
    mocks.apiPost
      .mockImplementationOnce(() =>
        Promise.resolve({ data: { url: "https://cdn.example/first.png" } })
      )
      .mockImplementationOnce((_url, _data, config) => {
        retrySignal = config?.signal
        return createDeferred<{ data: { url: string } }>().promise
      })
    const { user } = await mountEditDialog({ mode: "card" })
    await editTitleAndPickImage(user, COPY.en)
    await saveOverTheNewerVersion(user)

    await user.click(await screen.findByRole("button", { name: COPY.en.cancelUpload }))
    await flushMicrotasks()

    expect(retrySignal?.aborted).toBe(true)
    expect(screen.getByTestId("snackbar")).toHaveTextContent("")
    expectCancelledRetry()
  })
})

describe("EventEditDialog abort before imageLoading commits", () => {
  afterEach(() => {
    cleanup()
  })

  function renderControlledDialog(onSave: (signal: AbortSignal) => void) {
    const i18n = createI18nInstance("en")
    const draft = eventFormDraft(baseEvent)
    const originalTimes = { startsAt: draft.starts_at, endsAt: draft.ends_at }
    const onClose = vi.fn()
    const setDraft = vi.fn()
    const setNewImage = vi.fn()

    const renderWithOpen = (open: boolean) => (
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="America/New_York">
          <EventEditDialog
            open={open}
            onClose={onClose}
            draft={draft}
            openedDraft={draft}
            setDraft={setDraft}
            onSave={onSave}
            loading={false}
            imageLoading={false}
            originalTimes={originalTimes}
            newImage={null}
            setNewImage={setNewImage}
            previewUrl={null}
          />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )

    const view = render(renderWithOpen(true))
    return { ...view, renderWithOpen, user: userEvent.setup() }
  }

  it("aborts the active upload signal when closed before imageLoading becomes true", async () => {
    let capturedSignal: AbortSignal | undefined
    const onSave = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal
    })
    const { rerender, renderWithOpen, user } = renderControlledDialog(onSave)

    await user.click(screen.getByRole("button", { name: COPY.en.save }))
    expect(onSave).toHaveBeenCalledOnce()
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    rerender(renderWithOpen(false))
    expect(capturedSignal?.aborted).toBe(true)
  })

  it("aborts the active upload signal when unmounted before imageLoading becomes true", async () => {
    let capturedSignal: AbortSignal | undefined
    const onSave = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal
    })
    const { unmount, user } = renderControlledDialog(onSave)

    await user.click(screen.getByRole("button", { name: COPY.en.save }))
    expect(onSave).toHaveBeenCalledOnce()
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    unmount()
    expect(capturedSignal?.aborted).toBe(true)
  })
})
