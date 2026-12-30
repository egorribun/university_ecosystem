import { createContext, useContext, useState, useSyncExternalStore, type ReactElement } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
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

type EventCreateDialogModule = typeof import("@/components/events/EventCreateDialog")
type EventCreateDialogProps = Parameters<EventCreateDialogModule["EventCreateDialog"]>[0]

const mocks = vi.hoisted(() => ({
  dialogProps: undefined as EventCreateDialogProps | undefined,
  createEvent: vi.fn<() => Promise<{ id: string }>>(),
  uploadEventImage:
    vi.fn<(file: File, eventId?: string | number, signal?: AbortSignal) => Promise<string>>(),
  apiGet: vi.fn<(url: string) => Promise<{ data: Record<string, unknown> }>>(),
  apiPatch:
    vi.fn<
      (
        url: string,
        data?: unknown,
        config?: { signal?: AbortSignal }
      ) => Promise<{ data: Record<string, never> }>
    >(),
  deleteEvent:
    vi.fn<(options: { path: { event_id: string }; throwOnError: boolean }) => Promise<unknown>>(),
  logError: vi.fn(),
}))

vi.mock("@/components/events/EventCreateDialog", async (importOriginal) => {
  const actual = await importOriginal<EventCreateDialogModule>()
  const RealEventCreateDialog = actual.EventCreateDialog
  return {
    ...actual,
    EventCreateDialog: (props: EventCreateDialogProps) => {
      mocks.dialogProps = props
      return <RealEventCreateDialog {...props} />
    },
  }
})

vi.mock("@/api/events", () => ({
  createEvent: mocks.createEvent,
  uploadEventImage: mocks.uploadEventImage,
}))
vi.mock("@/api/client", () => ({
  default: {
    get: mocks.apiGet,
    patch: mocks.apiPatch,
  },
}))
vi.mock("@/api/generated", () => ({
  deleteEventApiV1EventsEventIdDelete: mocks.deleteEvent,
}))
vi.mock("@/app/logger", () => ({
  logError: mocks.logError,
}))

import { AxiosError, AxiosHeaders } from "axios"
import {
  EventImageAttachError,
  EventUploadCancelledError,
} from "@/components/events/EventCreateDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { EventFormDialog } from "@/features/events/components/EventFormDialog"
import { createI18nInstance } from "@/i18n/config"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

type Language = "en" | "ru"

const COPY: Record<
  Language,
  {
    createTitle: string
    titleLabel: string
    locationLabel: string
    startLabel: string
    endLabel: string
    titleValue: string
    locationValue: string
    createButton: string
    cancelUpload: string
    previewAlt: string
    uploadFailed: string
    discardTitle: string
    discardDescription: string
    keepEditing: string
    discardChanges: string
    clearButton: string
  }
> = {
  en: {
    createTitle: "Create an event",
    titleLabel: "Title (English)",
    locationLabel: "Location (English)",
    startLabel: "Start",
    endLabel: "End",
    titleValue: "Autumn lecture",
    locationValue: "Hall 201",
    createButton: "Create",
    cancelUpload: "Cancel upload",
    previewAlt: "Event image preview",
    uploadFailed: "Couldn't upload the file",
    discardTitle: "Discard your changes?",
    discardDescription: "You have unsaved changes. Do you want to discard them?",
    keepEditing: "Keep editing",
    discardChanges: "Discard changes",
    clearButton: "Clear",
  },
  ru: {
    createTitle: "Создать мероприятие",
    titleLabel: "Название",
    locationLabel: "Место",
    startLabel: "Начало",
    endLabel: "Окончание",
    titleValue: "Осенняя лекция",
    locationValue: "Аудитория 201",
    createButton: "Создать",
    cancelUpload: "Отменить загрузку",
    previewAlt: "Предпросмотр изображения мероприятия",
    uploadFailed: "Не удалось загрузить файл",
    discardTitle: "Отменить изменения?",
    discardDescription: "Есть несохранённые изменения. Отменить их?",
    keepEditing: "Продолжить редактирование",
    discardChanges: "Отменить изменения",
    clearButton: "Очистить",
  },
}

const START_VALUE = "2026-06-15T10:00"
const END_VALUE = "2026-06-15T12:00"

const DIRECT_DRAFT = {
  title: COPY.en.titleValue,
  title_en: "",
  description: "",
  description_en: "",
  event_type: "",
  event_type_en: "",
  location: COPY.en.locationValue,
  location_en: "",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  speaker: "",
}

const testUser: User = {
  id: "user-1",
  email: "student@university.edu",
  is_active: true,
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
  language: Language
  onClose: () => void
  onSuccess: () => void
}

const HarnessContext = createContext<HarnessConfig>({
  language: "en",
  onClose: () => undefined,
  onSuccess: () => undefined,
})

function CreateFormHarness(): ReactElement {
  const config = useContext(HarnessContext)
  const [open, setOpen] = useState(true)
  return (
    <EventFormDialog
      open={open}
      onClose={() => {
        setOpen(false)
        config.onClose()
      }}
      onSuccess={config.onSuccess}
      language={config.language}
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
  component: CreateFormHarness,
})
const routeTree = rootRoute.addChildren([prevRoute, formRoute])

let previousUrl = ""
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | undefined

async function mountCreateDialog({
  language = "en",
  onClose = vi.fn(),
  onSuccess = vi.fn(),
}: Partial<HarnessConfig> = {}) {
  window.history.replaceState(null, "", "/prev")
  const history = createBrowserHistory()
  activeHistory = history
  const router = createRouter({ routeTree, history })

  await router.load()
  router.history.push("/form", {})
  history.flush()
  await router.load()
  expect(router.state.location.pathname).toBe("/form")

  const i18n = createI18nInstance(language)
  const user = userEvent.setup()

  const { unmount } = render(
    <I18nextProvider i18n={i18n}>
      <CampusTimezoneProvider timeZone="America/New_York">
        <HarnessContext.Provider value={{ language, onClose, onSuccess }}>
          <RouterProvider router={router} />
        </HarnessContext.Provider>
      </CampusTimezoneProvider>
    </I18nextProvider>
  )

  await screen.findByRole("dialog", { name: COPY[language].createTitle })

  return { history, router, user, onClose, onSuccess, unmount }
}

async function fillFormAndPickImage(
  user: ReturnType<typeof userEvent.setup>,
  copy: (typeof COPY)[Language]
) {
  await user.type(screen.getByLabelText(copy.titleLabel), copy.titleValue)
  await user.type(screen.getByLabelText(copy.locationLabel), copy.locationValue)
  fireEvent.change(screen.getByLabelText(copy.startLabel), { target: { value: START_VALUE } })
  fireEvent.change(screen.getByLabelText(copy.endLabel), { target: { value: END_VALUE } })
  const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
  await user.upload(getFileInput(), file)
  expect(await screen.findByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")
  return file
}

describe("EventFormDialog upload cancellation", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    activeHistory = undefined
    stubObjectUrl()
    useAuthStore.setState({ user: testUser })
    mocks.dialogProps = undefined
    mocks.createEvent.mockReset()
    mocks.uploadEventImage.mockReset()
    mocks.apiGet.mockReset()
    mocks.apiPatch.mockReset()
    mocks.deleteEvent.mockReset()
    mocks.logError.mockReset()
    mocks.apiGet.mockResolvedValue({ data: {} })
    mocks.apiPatch.mockResolvedValue({ data: {} })
    mocks.deleteEvent.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem("ecosystem.session.generation.v1")
    acceptBrowserSessionGeneration()
    mocks.dialogProps = undefined
    activeHistory?.destroy()
    activeHistory = undefined
    window.history.replaceState(previousState, "", previousUrl)
    useAuthStore.setState({ user: null })
    restoreObjectUrl()
  })

  it.each<Language>(["en", "ru"])(
    "cancels a newly created event upload in %s, rolls back the event, keeps edits and preview, and allows resubmitting",
    async (language) => {
      const copy = COPY[language]
      let firstSignal: AbortSignal | undefined
      let secondSignal: AbortSignal | undefined
      const firstUpload = createDeferred<string>()
      mocks.createEvent
        .mockResolvedValueOnce({ id: "created-1" })
        .mockResolvedValueOnce({ id: "created-2" })
      mocks.uploadEventImage
        .mockImplementationOnce((_file, _eventId, signal) => {
          firstSignal = signal
          return firstUpload.promise
        })
        .mockImplementationOnce((_file, _eventId, signal) => {
          secondSignal = signal
          return Promise.resolve("https://cdn.example/created-2.png")
        })

      const { user, onClose, onSuccess } = await mountCreateDialog({ language })
      const file = await fillFormAndPickImage(user, copy)
      await user.click(screen.getByRole("button", { name: copy.createButton }))
      await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

      await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
      await flushMicrotasks()

      expect(firstSignal).toBeInstanceOf(AbortSignal)
      expect(firstSignal?.aborted).toBe(true)
      expect(mocks.createEvent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ is_active: false })
      )
      await waitFor(() =>
        expect(mocks.deleteEvent).toHaveBeenCalledWith({
          path: { event_id: "created-1" },
          throwOnError: true,
        })
      )
      expect(mocks.apiPatch).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByRole("dialog", { name: copy.createTitle })).toBeInTheDocument()
      expect(screen.getByLabelText(copy.titleLabel)).toBeEnabled()
      expect(screen.getByLabelText(copy.titleLabel)).toHaveValue(copy.titleValue)
      expect(screen.getByLabelText(copy.locationLabel)).toHaveValue(copy.locationValue)
      expect(screen.getByLabelText(copy.startLabel)).toHaveValue(START_VALUE)
      expect(screen.getByLabelText(copy.endLabel)).toHaveValue(END_VALUE)
      expect(screen.getByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")

      const createButton = screen.getByRole("button", { name: copy.createButton })
      expect(createButton).toBeEnabled()
      await user.click(createButton)

      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(mocks.createEvent).toHaveBeenCalledTimes(2)
      expect(mocks.createEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ is_active: false })
      )
      expect(mocks.uploadEventImage).toHaveBeenCalledTimes(2)
      expect(mocks.uploadEventImage).toHaveBeenNthCalledWith(2, file, "created-2", secondSignal)
      expect(secondSignal).toBeInstanceOf(AbortSignal)
      expect(secondSignal).not.toBe(firstSignal)
      expect(secondSignal?.aborted).toBe(false)
      expect(mocks.apiPatch).toHaveBeenCalledOnce()
      expect(mocks.apiPatch).toHaveBeenCalledWith(
        "/events/created-2",
        {
          image_url: "https://cdn.example/created-2.png",
          is_active: true,
        },
        { signal: expect.any(AbortSignal) }
      )
      expect(onSuccess).toHaveBeenCalledOnce()
    }
  )

  it("falls back to the image-not-attached state when rollback delete fails and retries upload without creating a second event", async () => {
    const copy = COPY.en
    let firstSignal: AbortSignal | undefined
    const firstUpload = createDeferred<string>()
    mocks.createEvent.mockResolvedValueOnce({ id: "created-rollback-fail" })
    mocks.deleteEvent.mockImplementationOnce(async () => {
      throw new Error("delete failed")
    })
    mocks.uploadEventImage
      .mockImplementationOnce((_file, _eventId, signal) => {
        firstSignal = signal
        return firstUpload.promise
      })
      .mockResolvedValueOnce("https://cdn.example/retried.png")

    const { user, onClose, onSuccess } = await mountCreateDialog()
    const file = await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
    await flushMicrotasks()

    expect(firstSignal).toBeInstanceOf(AbortSignal)
    expect(firstSignal?.aborted).toBe(true)
    await waitFor(() =>
      expect(mocks.deleteEvent).toHaveBeenCalledWith({
        path: { event_id: "created-rollback-fail" },
        throwOnError: true,
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(copy.uploadFailed)
    expect(screen.getByLabelText(copy.titleLabel)).toBeDisabled()
    expect(screen.getByLabelText(copy.locationLabel)).toBeDisabled()
    expect(screen.getByLabelText(copy.startLabel)).toBeDisabled()
    expect(screen.getByLabelText(copy.endLabel)).toBeDisabled()
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(mocks.createEvent).toHaveBeenCalledOnce()
    expect(mocks.createEvent).toHaveBeenCalledWith(expect.objectContaining({ is_active: false }))
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(2)
    expect(mocks.uploadEventImage).toHaveBeenNthCalledWith(
      2,
      file,
      "created-rollback-fail",
      expect.any(AbortSignal)
    )
    expect(mocks.apiPatch).toHaveBeenCalledOnce()
    expect(mocks.apiPatch).toHaveBeenCalledWith(
      "/events/created-rollback-fail",
      {
        image_url: "https://cdn.example/retried.png",
        is_active: true,
      },
      { signal: expect.any(AbortSignal) }
    )
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("cancels a retried upload on an earlier-created event without deleting it or showing a new error alert", async () => {
    const copy = COPY.en
    let retrySignal: AbortSignal | undefined
    const retryUpload = createDeferred<string>()
    mocks.createEvent.mockResolvedValueOnce({ id: "created-existing" })
    mocks.uploadEventImage
      .mockImplementationOnce(async () => {
        throw new Error("network drop")
      })
      .mockImplementationOnce((_file, _eventId, signal) => {
        retrySignal = signal
        return retryUpload.promise
      })

    const { user, onClose, onSuccess } = await mountCreateDialog()
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    expect(await screen.findByRole("alert")).toHaveTextContent(copy.uploadFailed)
    expect(onSuccess).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
    await flushMicrotasks()

    expect(retrySignal).toBeInstanceOf(AbortSignal)
    expect(retrySignal?.aborted).toBe(true)
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: copy.cancelUpload })).not.toBeInTheDocument()
    )
    expect(screen.getByRole("button", { name: copy.createButton })).toBeEnabled()
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(mocks.createEvent).toHaveBeenCalledOnce()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByLabelText(copy.titleLabel)).toBeDisabled()
    expect(screen.getByLabelText(copy.titleLabel)).toHaveValue(copy.titleValue)
    expect(screen.getByLabelText(copy.locationLabel)).toHaveValue(copy.locationValue)
    expect(screen.getByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")
  })

  it("asks nothing on Escape during upload and keeps uploading", async () => {
    const copy = COPY.en
    let capturedSignal: AbortSignal | undefined
    const pendingUpload = createDeferred<string>()
    mocks.createEvent.mockResolvedValueOnce({ id: "created-escape" })
    mocks.uploadEventImage.mockImplementationOnce((_file, _eventId, signal) => {
      capturedSignal = signal
      return pendingUpload.promise
    })

    const { user, onClose } = await mountCreateDialog()
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("dialog", { name: copy.discardTitle })).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: copy.createTitle })).toBeInTheDocument()
    expect(capturedSignal?.aborted).toBe(false)
    expect(screen.getByRole("button", { name: copy.cancelUpload })).toBeInTheDocument()
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("stays on the form on Back during upload, asking nothing", async () => {
    const copy = COPY.en
    let capturedSignal: AbortSignal | undefined
    const pendingUpload = createDeferred<string>()
    mocks.createEvent.mockResolvedValueOnce({ id: "created-back" })
    mocks.uploadEventImage.mockImplementationOnce((_file, _eventId, signal) => {
      capturedSignal = signal
      return pendingUpload.promise
    })

    const { router, user, onClose } = await mountCreateDialog()
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true })
    )
    window.history.back()
    await popped

    await waitFor(() => expect(window.location.pathname).toBe("/form"))
    expect(router.state.location.pathname).toBe("/form")
    expect(screen.queryByRole("dialog", { name: copy.discardTitle })).not.toBeInTheDocument()
    expect(capturedSignal?.aborted).toBe(false)
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("rolls back the newly created event without patching when the upload resolves right as abort fires", async () => {
    const copy = COPY.en
    let capturedSignal: AbortSignal | undefined
    mocks.createEvent.mockResolvedValueOnce({ id: "created-race" })
    mocks.uploadEventImage.mockImplementationOnce(
      (_file, _eventId, signal) =>
        new Promise<string>((resolve) => {
          capturedSignal = signal
          signal?.addEventListener("abort", () => resolve("https://cdn.example/cover.png"), {
            once: true,
          })
        })
    )

    const { user, onClose, onSuccess } = await mountCreateDialog()
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

    await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
    await flushMicrotasks()

    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(true)
    await waitFor(() =>
      expect(mocks.deleteEvent).toHaveBeenCalledWith({
        path: { event_id: "created-race" },
        throwOnError: true,
      })
    )
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: copy.createTitle })).toBeInTheDocument()
    expect(screen.getByLabelText(copy.titleLabel)).toHaveValue(copy.titleValue)
    expect(screen.getByAltText(copy.previewAlt)).toHaveAttribute("src", "blob:preview-1")
  })

  it("deletes an unpublished draft event when discarding after an upload failure", async () => {
    const copy = COPY.en
    mocks.createEvent.mockResolvedValueOnce({ id: "created-discard" })
    mocks.uploadEventImage.mockRejectedValueOnce(new Error("upload failed"))

    const { user, onClose, onSuccess } = await mountCreateDialog()
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    expect(await screen.findByRole("alert")).toHaveTextContent(copy.uploadFailed)
    expect(onSuccess).not.toHaveBeenCalled()

    await user.keyboard("{Escape}")
    await screen.findByRole("dialog", { name: copy.discardTitle })
    await user.click(screen.getByRole("button", { name: copy.discardChanges }))

    await waitFor(() =>
      expect(mocks.deleteEvent).toHaveBeenCalledWith({
        path: { event_id: "created-discard" },
        throwOnError: true,
      })
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("still closes the dialog and logs the error when discard delete fails after an upload failure", async () => {
    const copy = COPY.en
    const deleteError = new Error("discard delete failed")
    mocks.createEvent.mockResolvedValueOnce({ id: "created-discard-fail" })
    mocks.uploadEventImage.mockRejectedValueOnce(new Error("upload failed"))
    mocks.deleteEvent.mockRejectedValueOnce(deleteError)

    const { user, onClose, onSuccess } = await mountCreateDialog()
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    expect(await screen.findByRole("alert")).toHaveTextContent(copy.uploadFailed)
    expect(onSuccess).not.toHaveBeenCalled()

    await user.keyboard("{Escape}")
    await screen.findByRole("dialog", { name: copy.discardTitle })
    await user.click(screen.getByRole("button", { name: copy.discardChanges }))

    await waitFor(() =>
      expect(mocks.deleteEvent).toHaveBeenCalledWith({
        path: { event_id: "created-discard-fail" },
        throwOnError: true,
      })
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventFormDialog] discard delete failed:",
      deleteError
    )
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("rolls back the draft without starting upload when aborted while createEvent is pending", async () => {
    const pendingCreate = createDeferred<{ id: string }>()
    const createStarted = createDeferred<void>()
    const onUploadPhaseChange = vi.fn()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockImplementationOnce(() => {
      createStarted.resolve()
      return pendingCreate.promise
    })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/never.png")

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
        onUploadPhaseChange,
      })
    )
    await createStarted.promise
    controller.abort()
    pendingCreate.resolve({ id: "evt-abort" })

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
    expect(onUploadPhaseChange).not.toHaveBeenCalledWith(true)
    expect(mocks.deleteEvent).toHaveBeenCalledOnce()
    expect(mocks.deleteEvent).toHaveBeenCalledWith({
      path: { event_id: "evt-abort" },
      throwOnError: true,
    })
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("passes the abort signal to the publish patch on the image-attach path", async () => {
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-signal" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt.png")

    const { onSuccess } = await mountCreateDialog()
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    await act(async () => {
      await onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    })

    expect(mocks.apiPatch).toHaveBeenCalledWith(
      "/events/evt-signal",
      {
        image_url: "https://cdn.example/evt.png",
        is_active: true,
      },
      { signal: controller.signal }
    )
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("stops waiting and rolls back when uploadEventImage aborts synchronously", async () => {
    const controller = new AbortController()
    const pendingUpload = createDeferred<string>()
    const onSuccess = vi.fn()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-sync-abort" })
    mocks.uploadEventImage.mockImplementationOnce(() => {
      controller.abort()
      return pendingUpload.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    await expect(
      Promise.resolve(
        onCreated?.(DIRECT_DRAFT, {
          imageFile: file,
          createdEventId: null,
          signal: controller.signal,
        })
      )
    ).rejects.toBeInstanceOf(EventUploadCancelledError)

    expect(mocks.deleteEvent).toHaveBeenCalledOnce()
    expect(mocks.deleteEvent).toHaveBeenCalledWith({
      path: { event_id: "evt-sync-abort" },
      throwOnError: true,
    })
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("publishes without an image when clearing the failed image and clicking Create", async () => {
    const copy = COPY.en
    mocks.createEvent.mockResolvedValueOnce({ id: "created-clear-publish" })
    mocks.uploadEventImage.mockRejectedValueOnce(new Error("upload failed"))

    const { user, onClose, onSuccess } = await mountCreateDialog()
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))

    expect(await screen.findByRole("alert")).toHaveTextContent(copy.uploadFailed)
    expect(mocks.createEvent).toHaveBeenCalledOnce()
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: copy.clearButton }))
    expect(screen.queryByAltText(copy.previewAlt)).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(mocks.createEvent).toHaveBeenCalledOnce()
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)
    expect(mocks.apiPatch).toHaveBeenCalledOnce()
    expect(mocks.apiPatch).toHaveBeenCalledWith("/events/created-clear-publish", {
      is_active: true,
    })
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("rolls back and does not hang or call onSuccess when closing aborts the upload before image upload starts", async () => {
    const copy = COPY.en
    const pendingCreate = createDeferred<{ id: string }>()
    const neverSettlingUpload = createDeferred<string>()
    mocks.createEvent.mockImplementationOnce(() => pendingCreate.promise)
    mocks.uploadEventImage.mockImplementationOnce(() => neverSettlingUpload.promise)

    const onClose = vi.fn()
    const onSuccess = vi.fn()
    let openState = true
    const listeners = new Set<() => void>()
    const subscribe = (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
    const getSnapshot = () => openState
    const setDialogOpen = (nextOpen: boolean) => {
      openState = nextOpen
      for (const listener of listeners) listener()
    }

    function ControllableHarness(): ReactElement {
      const open = useSyncExternalStore(subscribe, getSnapshot)
      return <EventFormDialog open={open} onClose={onClose} onSuccess={onSuccess} language="en" />
    }

    const localRootRoute = createRootRoute({ component: Outlet })
    const localPrevRoute = createRoute({
      getParentRoute: () => localRootRoute,
      path: "/prev",
      component: () => <div>Previous page</div>,
    })
    const localFormRoute = createRoute({
      getParentRoute: () => localRootRoute,
      path: "/form",
      component: ControllableHarness,
    })
    const localRouteTree = localRootRoute.addChildren([localPrevRoute, localFormRoute])

    window.history.replaceState(null, "", "/prev")
    const history = createBrowserHistory()
    activeHistory = history
    const router = createRouter({ routeTree: localRouteTree, history })
    await router.load()
    router.history.push("/form", {})
    history.flush()
    await router.load()

    const i18n = createI18nInstance("en")
    const user = userEvent.setup()
    render(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="America/New_York">
          <RouterProvider router={router} />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )

    await screen.findByRole("dialog", { name: copy.createTitle })
    await fillFormAndPickImage(user, copy)
    await user.click(screen.getByRole("button", { name: copy.createButton }))
    await waitFor(() => expect(mocks.createEvent).toHaveBeenCalledTimes(1))

    act(() => {
      setDialogOpen(false)
    })
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

    await act(async () => {
      pendingCreate.resolve({ id: "created-after-close" })
      await pendingCreate.promise
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    await waitFor(() =>
      expect(mocks.deleteEvent).toHaveBeenCalledWith({
        path: { event_id: "created-after-close" },
        throwOnError: true,
      })
    )
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("rolls back cleanly without an unhandled rejection when the upload rejects after cancel", async () => {
    const copy = COPY.en
    const pendingUpload = createDeferred<string>()
    let capturedSignal: AbortSignal | undefined
    mocks.createEvent.mockResolvedValueOnce({ id: "created-late-reject" })
    mocks.uploadEventImage.mockImplementationOnce((_file, _eventId, signal) => {
      capturedSignal = signal
      return pendingUpload.promise
    })

    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      unhandledRejections.push(event.reason)
    }
    window.addEventListener("unhandledrejection", onUnhandledRejection)

    try {
      const { user, onClose, onSuccess } = await mountCreateDialog()
      await fillFormAndPickImage(user, copy)
      await user.click(screen.getByRole("button", { name: copy.createButton }))
      await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

      await user.click(await screen.findByRole("button", { name: copy.cancelUpload }))
      await waitFor(() =>
        expect(mocks.deleteEvent).toHaveBeenCalledWith({
          path: { event_id: "created-late-reject" },
          throwOnError: true,
        })
      )

      expect(capturedSignal).toBeInstanceOf(AbortSignal)
      expect(capturedSignal?.aborted).toBe(true)

      await act(async () => {
        pendingUpload.reject(new Error("Network dropped"))
        await Promise.resolve()
        await Promise.resolve()
      })
      await flushMicrotasks()

      expect(mocks.apiPatch).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByRole("dialog", { name: copy.createTitle })).toBeInTheDocument()
      expect(unhandledRejections).toEqual([])
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandledRejection)
    }
  })

  it("does not roll back the draft on unmount abort after the session changes while createEvent is pending", async () => {
    const pendingCreate = createDeferred<{ id: string }>()
    const createStarted = createDeferred<void>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockImplementationOnce(() => {
      createStarted.resolve()
      return pendingCreate.promise
    })

    const { unmount } = await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await createStarted.promise
    invalidateSessionEpoch()
    unmount()
    controller.abort()
    pendingCreate.resolve({ id: "evt-session-change" })

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("probes on publish patch abort and rolls back without logging an attach error when the event is not found", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    const requestConfig = { headers: new AxiosHeaders() }
    const notFoundError = new AxiosError(
      "Not found",
      AxiosError.ERR_BAD_REQUEST,
      requestConfig,
      undefined,
      {
        data: {},
        status: 404,
        statusText: "Not Found",
        headers: {},
        config: requestConfig,
      }
    )
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-patch-abort-404" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-404.png")
    mocks.apiPatch.mockImplementationOnce((_url, _data, config) => {
      patchStarted.resolve()
      config?.signal?.addEventListener(
        "abort",
        () => pendingPatch.reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      )
      return pendingPatch.promise
    })
    mocks.apiGet.mockRejectedValueOnce(notFoundError)

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await patchStarted.promise
    controller.abort()

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.apiGet).toHaveBeenCalledOnce()
    expect(mocks.apiGet).toHaveBeenCalledWith("/events/evt-patch-abort-404")
    expect(mocks.deleteEvent).toHaveBeenCalledOnce()
    expect(mocks.deleteEvent).toHaveBeenCalledWith({
      path: { event_id: "evt-patch-abort-404" },
      throwOnError: true,
    })
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("probes on publish patch abort and refreshes without logging an attach error when the event is already published", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-patch-abort-200" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-200.png")
    mocks.apiPatch.mockImplementationOnce((_url, _data, config) => {
      patchStarted.resolve()
      config?.signal?.addEventListener(
        "abort",
        () => pendingPatch.reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      )
      return pendingPatch.promise
    })
    mocks.apiGet.mockResolvedValueOnce({ data: { id: "evt-patch-abort-200" } })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await patchStarted.promise
    controller.abort()

    await expect(submitPromise).resolves.toBeUndefined()
    expect(mocks.apiGet).toHaveBeenCalledOnce()
    expect(mocks.apiGet).toHaveBeenCalledWith("/events/evt-patch-abort-200")
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("does not attach, roll back, or log after the session changes while uploadEventImage is pending", async () => {
    const pendingUpload = createDeferred<string>()
    const uploadStarted = createDeferred<void>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-session-during-upload" })
    mocks.uploadEventImage.mockImplementationOnce(() => {
      uploadStarted.resolve()
      return pendingUpload.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await uploadStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    controller.abort()
    pendingUpload.resolve("https://cdn.example/never.png")

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("does not probe, roll back, or log when publish patch fails after the session changes", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-session-during-patch" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-session-patch.png")
    mocks.apiPatch.mockImplementationOnce(() => {
      patchStarted.resolve()
      return pendingPatch.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await patchStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingPatch.reject(new Error("Patch failed after session change"))

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.apiGet).not.toHaveBeenCalled()
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("throws EventImageAttachError and logs the probe failure when publish patch abort probe returns 500", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    const requestConfig = { headers: new AxiosHeaders() }
    const serverError = new AxiosError(
      "Server error",
      AxiosError.ERR_BAD_RESPONSE,
      requestConfig,
      undefined,
      {
        data: {},
        status: 500,
        statusText: "Internal Server Error",
        headers: {},
        config: requestConfig,
      }
    )
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-patch-abort-500" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-500.png")
    mocks.apiPatch.mockImplementationOnce((_url, _data, config) => {
      patchStarted.resolve()
      config?.signal?.addEventListener(
        "abort",
        () => pendingPatch.reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      )
      return pendingPatch.promise
    })
    mocks.apiGet.mockRejectedValueOnce(serverError)

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await patchStarted.promise
    controller.abort()

    await expect(submitPromise).rejects.toBeInstanceOf(EventImageAttachError)
    expect(mocks.apiGet).toHaveBeenCalledOnce()
    expect(mocks.apiGet).toHaveBeenCalledWith("/events/evt-patch-abort-500")
    expect(mocks.logError).toHaveBeenCalledOnce()
    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventFormDialog] publish probe failed:",
      serverError
    )
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("does not roll back or log when the session changes while a publish abort probe returns 404", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const probeStarted = createDeferred<void>()
    const pendingProbe = createDeferred<{ data: { id: string } }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    const requestConfig = { headers: new AxiosHeaders() }
    const notFoundError = new AxiosError(
      "Not found",
      AxiosError.ERR_BAD_REQUEST,
      requestConfig,
      undefined,
      {
        data: {},
        status: 404,
        statusText: "Not Found",
        headers: {},
        config: requestConfig,
      }
    )
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-session-probe-404" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-session-probe-404.png")
    mocks.apiPatch.mockImplementationOnce((_url, _data, config) => {
      patchStarted.resolve()
      config?.signal?.addEventListener(
        "abort",
        () => pendingPatch.reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      )
      return pendingPatch.promise
    })
    mocks.apiGet.mockImplementationOnce(() => {
      probeStarted.resolve()
      return pendingProbe.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await patchStarted.promise
    controller.abort()
    await probeStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingProbe.reject(notFoundError)

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.apiGet).toHaveBeenCalledOnce()
    expect(mocks.apiGet).toHaveBeenCalledWith("/events/evt-session-probe-404")
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("does not refresh or log when the session changes while a publish abort probe returns 200", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const probeStarted = createDeferred<void>()
    const pendingProbe = createDeferred<{ data: { id: string } }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-session-probe-200" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-session-probe-200.png")
    mocks.apiPatch.mockImplementationOnce((_url, _data, config) => {
      patchStarted.resolve()
      config?.signal?.addEventListener(
        "abort",
        () => pendingPatch.reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      )
      return pendingPatch.promise
    })
    mocks.apiGet.mockImplementationOnce(() => {
      probeStarted.resolve()
      return pendingProbe.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await patchStarted.promise
    controller.abort()
    await probeStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingProbe.resolve({ data: { id: "evt-session-probe-200" } })

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.apiGet).toHaveBeenCalledOnce()
    expect(mocks.apiGet).toHaveBeenCalledWith("/events/evt-session-probe-200")
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("does not log an attach error when the session changes while a publish abort probe returns 500", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const probeStarted = createDeferred<void>()
    const pendingProbe = createDeferred<{ data: { id: string } }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    const requestConfig = { headers: new AxiosHeaders() }
    const serverError = new AxiosError(
      "Server error",
      AxiosError.ERR_BAD_RESPONSE,
      requestConfig,
      undefined,
      {
        data: {},
        status: 500,
        statusText: "Internal Server Error",
        headers: {},
        config: requestConfig,
      }
    )
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-session-probe-500" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-session-probe-500.png")
    mocks.apiPatch.mockImplementationOnce((_url, _data, config) => {
      patchStarted.resolve()
      config?.signal?.addEventListener(
        "abort",
        () => pendingPatch.reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      )
      return pendingPatch.promise
    })
    mocks.apiGet.mockImplementationOnce(() => {
      probeStarted.resolve()
      return pendingProbe.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await patchStarted.promise
    controller.abort()
    await probeStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingProbe.reject(serverError)

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.apiGet).toHaveBeenCalledOnce()
    expect(mocks.apiGet).toHaveBeenCalledWith("/events/evt-session-probe-500")
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("throws EventUploadCancelledError without logging when the session changes during rollback delete failure", async () => {
    const deleteStarted = createDeferred<void>()
    const pendingDelete = createDeferred<unknown>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    controller.abort()
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-cancel-delete-session" })
    mocks.deleteEvent.mockImplementationOnce(() => {
      deleteStarted.resolve()
      return pendingDelete.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: new File([PNG_BYTES], "cover.png", { type: "image/png" }),
        createdEventId: null,
        signal: controller.signal,
      })
    )
    await deleteStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingDelete.reject(new Error("delete failed after session change"))

    await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("cancels without deleting when the session changes before rollback delete module resolves", async () => {
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const createStarted = createDeferred<void>()
    const created = createDeferred<{ id: string }>()
    mocks.createEvent.mockImplementationOnce(() => {
      createStarted.resolve()
      return created.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    controller.abort()
    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: new File([PNG_BYTES], "cover.png", { type: "image/png" }),
        createdEventId: null,
        signal: controller.signal,
      })
    )
    const expectation = expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    await createStarted.promise
    created.resolve({ id: "evt-cancel-import-session" })
    await Promise.resolve()
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })

    await expectation
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it.each(["resolve", "reject"] as const)(
    "cancels retry publish when the session changes before patch %s settles",
    async (outcome) => {
      const patchStarted = createDeferred<void>()
      const pendingPatch = createDeferred<{ data: Record<string, never> }>()
      const onSuccess = vi.fn()
      mocks.apiPatch.mockImplementationOnce(() => {
        patchStarted.resolve()
        return pendingPatch.promise
      })

      await mountCreateDialog({ onSuccess })
      const onCreated = mocks.dialogProps?.onCreated
      expect(onCreated).toBeDefined()

      const submitPromise = Promise.resolve(
        onCreated?.(DIRECT_DRAFT, {
          imageFile: null,
          createdEventId: "evt-retry-session",
        })
      )
      await patchStarted.promise
      await act(async () => {
        invalidateSessionEpoch()
        await Promise.resolve()
      })
      if (outcome === "resolve") {
        pendingPatch.resolve({ data: {} })
      } else {
        pendingPatch.reject(new Error("retry patch failed"))
      }

      await expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
      expect(mocks.logError).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
    }
  )

  it("ignores discard probe and delete results after the session changes", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const probeStarted = createDeferred<void>()
    const pendingProbe = createDeferred<{ data: { id: string } }>()
    const onSuccess = vi.fn()
    mocks.apiPatch.mockImplementationOnce(() => {
      patchStarted.resolve()
      return pendingPatch.promise
    })
    mocks.apiGet.mockImplementationOnce(() => {
      probeStarted.resolve()
      return pendingProbe.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    const onDiscard = mocks.dialogProps?.onDiscardCreatedEvent
    expect(onCreated).toBeDefined()
    expect(onDiscard).toBeDefined()

    const retryPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: null,
        createdEventId: "evt-discard-probe-session",
      })
    )
    await patchStarted.promise
    pendingPatch.reject(new Error("publish failed"))
    await expect(retryPromise).rejects.toThrow("publish failed")

    const discardPromise = Promise.resolve(onDiscard?.("evt-discard-probe-session"))
    await probeStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingProbe.resolve({ data: { id: "evt-discard-probe-session" } })
    await discardPromise

    expect(onSuccess).not.toHaveBeenCalled()
    expect(mocks.deleteEvent).not.toHaveBeenCalled()
  })

  it("does not log discard delete failures after the session changes", async () => {
    const deleteStarted = createDeferred<void>()
    const pendingDelete = createDeferred<unknown>()
    mocks.deleteEvent.mockImplementationOnce(() => {
      deleteStarted.resolve()
      return pendingDelete.promise
    })

    await mountCreateDialog()
    const onDiscard = mocks.dialogProps?.onDiscardCreatedEvent
    expect(onDiscard).toBeDefined()

    const discardPromise = Promise.resolve(onDiscard?.("evt-discard-delete-session"))
    await deleteStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingDelete.reject(new Error("discard delete failed"))
    await discardPromise

    expect(mocks.logError).not.toHaveBeenCalled()
  })

  it("does not delete a discarded event if the session changes before the delete module resolves", async () => {
    await mountCreateDialog()
    const onDiscard = mocks.dialogProps?.onDiscardCreatedEvent
    expect(onDiscard).toBeDefined()

    const discardPromise = Promise.resolve(onDiscard?.("evt-discard-import-session"))
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    await discardPromise

    expect(mocks.deleteEvent).not.toHaveBeenCalled()
  })

  it("clears tracked publish-attempted event ids when session validity changes", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    mocks.apiPatch.mockImplementationOnce(() => {
      patchStarted.resolve()
      return pendingPatch.promise
    })

    await mountCreateDialog()
    const onCreated = mocks.dialogProps?.onCreated
    const onDiscard = mocks.dialogProps?.onDiscardCreatedEvent
    expect(onCreated).toBeDefined()
    expect(onDiscard).toBeDefined()

    const retryPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: null,
        createdEventId: "evt-clear-attempted",
      })
    )
    await patchStarted.promise
    pendingPatch.reject(new Error("publish failed"))
    await expect(retryPromise).rejects.toThrow("publish failed")

    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })

    await onDiscard?.("evt-clear-attempted")

    expect(mocks.apiGet).not.toHaveBeenCalled()
    expect(mocks.deleteEvent).toHaveBeenCalledOnce()
  })

  it("cancels without refreshing when the session changes before an image publish patch resolves", async () => {
    const patchStarted = createDeferred<void>()
    const pendingPatch = createDeferred<{ data: Record<string, never> }>()
    const onSuccess = vi.fn()
    const controller = new AbortController()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "evt-image-patch-resolve-session" })
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example/evt-image-patch.png")
    mocks.apiPatch.mockImplementationOnce(() => {
      patchStarted.resolve()
      return pendingPatch.promise
    })

    await mountCreateDialog({ onSuccess })
    const onCreated = mocks.dialogProps?.onCreated
    expect(onCreated).toBeDefined()

    const submitPromise = Promise.resolve(
      onCreated?.(DIRECT_DRAFT, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    )
    const expectation = expect(submitPromise).rejects.toBeInstanceOf(EventUploadCancelledError)
    await patchStarted.promise
    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })
    pendingPatch.resolve({ data: {} })

    await expectation
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })
})
