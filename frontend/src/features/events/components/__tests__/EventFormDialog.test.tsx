import { act, render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { CreateEventPayload } from "@/api/events"
import { EventImageAttachError } from "@/components/events/EventCreateDialog"
import type { EventCreateSubmitOptions } from "@/components/events/EventCreateDialog"

type CapturedProps = {
  open: boolean
  onClose: () => void
  onCreated: (draft: CreateEventPayload, options?: EventCreateSubmitOptions) => Promise<void>
  language: "ru" | "en"
}

const mocks = vi.hoisted(() => ({
  props: undefined as CapturedProps | undefined,
  createEvent: vi.fn(),
  uploadEventImage: vi.fn(),
  apiPatch: vi.fn(),
  logError: vi.fn(),
}))

type EventCreateDialogModule = typeof import("@/components/events/EventCreateDialog")

vi.mock("@/components/events/EventCreateDialog", async (importOriginal) => {
  const actual = (await importOriginal()) as EventCreateDialogModule
  return {
    ...actual,
    EventCreateDialog: (props: CapturedProps) => {
      mocks.props = props
      return <div data-testid="event-create-dialog" />
    },
  }
})

vi.mock("@/api/events", () => ({
  createEvent: mocks.createEvent,
  uploadEventImage: mocks.uploadEventImage,
}))
vi.mock("@/api/client", () => ({
  default: {
    patch: mocks.apiPatch,
  },
}))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import { EventFormDialog } from "@/features/events/components/EventFormDialog"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const draft: CreateEventPayload = {
  title: "Runtime event",
  starts_at: "2026-08-14T10:00:00Z",
  ends_at: "2026-08-14T11:00:00Z",
}

describe("EventFormDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.props = undefined
    mocks.uploadEventImage.mockResolvedValue("https://cdn.example.com/event-cover.png")
    mocks.apiPatch.mockResolvedValue({ data: {} })
  })

  it("forwards dialog props and preserves the current scroll anchor after creation", async () => {
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
    mocks.createEvent.mockResolvedValue({ id: "event-1" })

    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="en" />)

    expect(mocks.props).toMatchObject({ open: true, onClose, language: "en" })
    await act(async () => mocks.props?.onCreated(draft))

    expect(mocks.createEvent).toHaveBeenCalledWith(draft)
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it("creates the event first, then uploads the image with the created UUID and patches the event", async () => {
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const callOrder: string[] = []
    mocks.createEvent.mockImplementation(async () => {
      callOrder.push("create")
      return { id: "uuid-event-99" }
    })
    mocks.uploadEventImage.mockImplementation(async () => {
      callOrder.push("upload")
      return " https://cdn.example.com/event-99.png "
    })
    mocks.apiPatch.mockImplementation(async () => {
      callOrder.push("patch")
      return { data: {} }
    })
    onSuccess.mockImplementation(() => {
      callOrder.push("refresh")
    })

    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="en" />)

    await act(async () => mocks.props?.onCreated(draft, { imageFile: file, createdEventId: null }))

    expect(callOrder).toEqual(["create", "upload", "patch", "refresh"])
    expect(mocks.createEvent).toHaveBeenCalledWith({ ...draft, is_active: false })
    expect(mocks.uploadEventImage).toHaveBeenCalledWith(file, "uuid-event-99")
    expect(mocks.apiPatch).toHaveBeenCalledWith("/events/uuid-event-99", {
      image_url: "https://cdn.example.com/event-99.png",
      is_active: true,
    })
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("reports image upload failure with EventImageAttachError and retries without double-creating", async () => {
    const uploadError = new Error("upload failed")
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    mocks.createEvent.mockResolvedValueOnce({ id: "uuid-event-42" })
    mocks.uploadEventImage
      .mockRejectedValueOnce(uploadError)
      .mockResolvedValueOnce("https://cdn.example.com/retried.png")

    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="ru" />)

    const firstAttempt = mocks.props?.onCreated(draft, { imageFile: file, createdEventId: null })
    await expect(firstAttempt).rejects.toBeInstanceOf(EventImageAttachError)
    await expect(firstAttempt).rejects.toMatchObject({ eventId: "uuid-event-42" })
    expect(mocks.createEvent).toHaveBeenCalledTimes(1)
    expect(mocks.createEvent).toHaveBeenCalledWith({ ...draft, is_active: false })
    expect(mocks.uploadEventImage).toHaveBeenCalledWith(file, "uuid-event-42")
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventFormDialog] event image attach failed:",
      uploadError
    )
    expect(onSuccess).not.toHaveBeenCalled()

    // Retry reuses createdEventId and never calls createEvent a second time
    await act(async () =>
      mocks.props?.onCreated(draft, { imageFile: file, createdEventId: "uuid-event-42" })
    )
    expect(mocks.createEvent).toHaveBeenCalledTimes(1)
    expect(mocks.uploadEventImage).toHaveBeenNthCalledWith(2, file, "uuid-event-42")
    expect(mocks.apiPatch).toHaveBeenCalledWith("/events/uuid-event-42", {
      image_url: "https://cdn.example.com/retried.png",
      is_active: true,
    })
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("rejects whitespace-only upload URLs and patch failures with EventImageAttachError", async () => {
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    mocks.createEvent.mockResolvedValueOnce({ id: "uuid-empty-url" })
    mocks.uploadEventImage.mockResolvedValueOnce("   ")

    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="en" />)
    await expect(
      mocks.props?.onCreated(draft, { imageFile: file, createdEventId: null })
    ).rejects.toMatchObject({
      name: "EventImageAttachError",
      eventId: "uuid-empty-url",
      cause: new Error("Image upload returned an empty URL"),
    })
    expect(mocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()

    const patchError = new Error("patch failed")
    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example.com/ok.png")
    mocks.apiPatch.mockRejectedValueOnce(patchError)

    await expect(
      mocks.props?.onCreated(draft, { imageFile: file, createdEventId: "uuid-empty-url" })
    ).rejects.toMatchObject({ name: "EventImageAttachError", eventId: "uuid-empty-url" })
    expect(mocks.createEvent).toHaveBeenCalledTimes(1)
    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventFormDialog] event image attach failed:",
      patchError
    )
    expect(onSuccess).not.toHaveBeenCalled()

    mocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example.com/recovered.png")
    mocks.apiPatch.mockResolvedValueOnce({ data: {} })
    await act(async () =>
      mocks.props?.onCreated(draft, { imageFile: file, createdEventId: "uuid-empty-url" })
    )
    expect(mocks.apiPatch).toHaveBeenLastCalledWith("/events/uuid-empty-url", {
      image_url: "https://cdn.example.com/recovered.png",
      is_active: true,
    })
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("completes without double-creating when retrying after clearing the failed image", async () => {
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const callOrder: string[] = []
    mocks.apiPatch.mockImplementationOnce(async () => {
      callOrder.push("patch")
      return { data: {} }
    })
    onSuccess.mockImplementation(() => {
      callOrder.push("refresh")
    })
    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="en" />)

    await act(async () =>
      mocks.props?.onCreated(draft, { imageFile: null, createdEventId: "uuid-already-created" })
    )

    expect(callOrder).toEqual(["patch", "refresh"])
    expect(mocks.createEvent).not.toHaveBeenCalled()
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
    expect(mocks.apiPatch).toHaveBeenCalledWith("/events/uuid-already-created", {
      is_active: true,
    })
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it("logs and rethrows when publishing an event after clearing the failed image fails", async () => {
    const publishError = new Error("publish failed")
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    mocks.apiPatch.mockRejectedValueOnce(publishError)

    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="en" />)
    await expect(
      mocks.props?.onCreated(draft, { imageFile: null, createdEventId: "uuid-already-created" })
    ).rejects.toBe(publishError)

    expect(mocks.createEvent).not.toHaveBeenCalled()
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
    expect(mocks.apiPatch).toHaveBeenCalledWith("/events/uuid-already-created", {
      is_active: true,
    })
    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventFormDialog] publish event failed:",
      publishError
    )
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("logs a creation failure and keeps the dialog open", async () => {
    const error = new Error("backend unavailable")
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    mocks.createEvent.mockRejectedValue(error)

    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="ru" />)
    const onCreated = mocks.props?.onCreated
    expect(onCreated).toBeDefined()
    await expect(onCreated?.(draft)).rejects.toBe(error)

    expect(mocks.logError).toHaveBeenCalledWith("[EventFormDialog] createEvent failed:", error)
    expect(onClose).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("does not turn a post-create refresh error into a create failure", async () => {
    const refreshError = new Error("refresh unavailable")
    const onClose = vi.fn()
    const onSuccess = vi.fn(async () => {
      throw refreshError
    })
    mocks.createEvent.mockResolvedValue({ id: "event-2" })

    render(<EventFormDialog open onClose={onClose} onSuccess={onSuccess} language="en" />)
    await expect(mocks.props?.onCreated(draft)).resolves.toBeUndefined()

    expect(mocks.createEvent).toHaveBeenCalledWith(draft)
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventFormDialog] refresh after create failed:",
      refreshError
    )
    expect(onClose).not.toHaveBeenCalled()
  })
})
