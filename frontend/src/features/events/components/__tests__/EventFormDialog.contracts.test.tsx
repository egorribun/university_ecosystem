import { render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { CreateEventPayload } from "@/api/events"
import {
  EventImageAttachError,
  type EventCreateSubmitOptions,
} from "@/components/events/EventCreateDialog"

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
  deleteEvent: vi.fn(),
  logError: vi.fn(),
}))

type EventCreateDialogModule = typeof import("@/components/events/EventCreateDialog")

vi.mock("@/components/events/EventCreateDialog", async (importOriginal) => {
  const actual = await importOriginal<EventCreateDialogModule>()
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
  default: { patch: mocks.apiPatch },
}))
vi.mock("@/api/generated", () => ({
  deleteEventApiV1EventsEventIdDelete: mocks.deleteEvent,
}))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import { EventFormDialog } from "@/features/events/components/EventFormDialog"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const draft: CreateEventPayload = {
  title: "Contract event",
  starts_at: "2026-08-14T10:00:00Z",
  ends_at: "2026-08-14T11:00:00Z",
}

describe("EventFormDialog contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.props = undefined
    mocks.createEvent.mockResolvedValue({ id: "event-1" })
    mocks.uploadEventImage.mockResolvedValue("https://cdn.example/cover.png")
    mocks.apiPatch.mockResolvedValue({ data: {} })
    mocks.deleteEvent.mockResolvedValue(undefined)
  })

  it("removes the abort listener after both fulfilled and rejected uploads", async () => {
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    render(<EventFormDialog open onClose={vi.fn()} onSuccess={vi.fn()} language="en" />)

    const firstController = new AbortController()
    const firstAdd = vi.spyOn(firstController.signal, "addEventListener")
    const firstRemove = vi.spyOn(firstController.signal, "removeEventListener")
    await mocks.props?.onCreated(draft, {
      imageFile: file,
      createdEventId: null,
      signal: firstController.signal,
    })
    const firstListener = firstAdd.mock.calls[0]?.[1]
    expect(firstListener).toBeTypeOf("function")
    expect(firstRemove).toHaveBeenCalledWith("abort", firstListener)

    const secondController = new AbortController()
    const secondAdd = vi.spyOn(secondController.signal, "addEventListener")
    const secondRemove = vi.spyOn(secondController.signal, "removeEventListener")
    mocks.uploadEventImage.mockRejectedValueOnce(new Error("upload boom"))
    await expect(
      mocks.props?.onCreated(draft, {
        imageFile: file,
        createdEventId: "event-1",
        signal: secondController.signal,
      })
    ).rejects.toBeInstanceOf(EventImageAttachError)
    const secondListener = secondAdd.mock.calls[0]?.[1]
    expect(secondListener).toBeTypeOf("function")
    expect(secondRemove).toHaveBeenCalledWith("abort", secondListener)
  })

  it("logs rollback delete errors after an aborted upload", async () => {
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    const controller = new AbortController()
    const deleteError = new Error("delete unavailable")
    mocks.deleteEvent.mockRejectedValueOnce(deleteError)
    mocks.uploadEventImage.mockImplementationOnce(() => {
      queueMicrotask(() => controller.abort())
      return new Promise<string>(() => undefined)
    })

    render(<EventFormDialog open onClose={vi.fn()} onSuccess={vi.fn()} language="en" />)
    await expect(
      mocks.props?.onCreated(draft, {
        imageFile: file,
        createdEventId: null,
        signal: controller.signal,
      })
    ).rejects.toBeInstanceOf(EventImageAttachError)

    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventFormDialog] rollback delete after cancel failed:",
      deleteError
    )
  })

  it("reports upload phase as true then false on success and non-abort failure", async () => {
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    const phases: boolean[] = []
    mocks.uploadEventImage.mockImplementationOnce(async () => {
      expect(phases).toEqual([true])
      return "https://cdn.example/cover.png"
    })
    render(<EventFormDialog open onClose={vi.fn()} onSuccess={vi.fn()} language="en" />)

    await mocks.props?.onCreated(draft, {
      imageFile: file,
      createdEventId: null,
      onUploadPhaseChange: (uploading) => phases.push(uploading),
    })
    expect(phases).toEqual([true, false])

    phases.length = 0
    mocks.uploadEventImage.mockRejectedValueOnce(new Error("upload boom"))
    await expect(
      mocks.props?.onCreated(draft, {
        imageFile: file,
        createdEventId: "event-1",
        onUploadPhaseChange: (uploading) => phases.push(uploading),
      })
    ).rejects.toBeInstanceOf(EventImageAttachError)
    expect(phases).toEqual([true, false])
  })
})
