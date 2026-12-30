import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const { language, useTranslationMock } = vi.hoisted(() => {
  const currentLanguage = { current: "en" }
  return {
    language: currentLanguage,
    useTranslationMock: vi.fn(() => ({
      t: (key: string) => key,
      i18n: {
        get language() {
          return currentLanguage.current
        },
        changeLanguage: () => Promise.resolve(),
      },
    })),
  }
})
const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  uploadEventImage: vi.fn(),
  logError: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "America/New_York",
}))
vi.mock("@/api/events", () => ({ uploadEventImage: mocks.uploadEventImage }))
vi.mock("@/api/client", () => ({
  default: { get: mocks.get, patch: mocks.patch },
  resetEtagCache: vi.fn(),
  registerSigningKeyAccessor: vi.fn(),
}))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import { EventDetailEditDialog } from "@/components/events/EventDetailEditDialog"
import { editConflictError } from "@/tests/helpers/editConflictError"
import type { Event } from "@/types/Event"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const baseEvent: Event = {
  id: "evt-1",
  title: "Мастер-класс",
  title_en: "Workshop",
  description: "Описание",
  description_en: "Description",
  location: "ГУК-305",
  location_en: "Main Building",
  event_type: "workshop",
  event_type_en: "Workshop",
  starts_at: "2026-06-15T14:00:00.000Z",
  ends_at: "2026-06-15T16:00:00.000Z",
  created_by: "u1",
  created_at: "2026-05-01T10:00:00.000Z",
  is_active: true,
  speaker: "Dr. Ivanova",
  image_url: "https://cdn.example/existing.png",
  image_url_optimized: null,
  version: "v1",
}

function renderDialog(overrides: Partial<Parameters<typeof EventDetailEditDialog>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const props = {
    open: true,
    onClose: vi.fn(),
    event: baseEvent,
    onSuccess: vi.fn(),
    onError: vi.fn(),
    ...overrides,
  }
  const view = render(
    <QueryClientProvider client={client}>
      <EventDetailEditDialog {...props} />
    </QueryClientProvider>
  )
  return { ...view, client, props }
}

const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })

describe("EventDetailEditDialog edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    language.current = "en"
    mocks.get.mockReset()
    mocks.patch.mockReset().mockResolvedValue({ data: {} })
    mocks.uploadEventImage.mockReset().mockResolvedValue("https://cdn.example/new.png")
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("aborts a pending image upload without patching when the user cancels the upload", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cancel-upload")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let capturedSignal!: AbortSignal
    let resolveUpload!: (url: string) => void
    mocks.uploadEventImage.mockImplementationOnce(
      (_file: File, _id: string, signal: AbortSignal) => {
        capturedSignal = signal
        return new Promise<string>((resolve) => {
          resolveUpload = resolve
        })
      }
    )
    const user = userEvent.setup()
    const { props } = renderDialog()

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected file input")
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    await screen.findByAltText("events:alt.preview")

    await user.click(saveButton())
    const cancelUploadButton = await screen.findByRole("button", {
      name: "common:buttons.cancelUpload",
    })
    expect(screen.getByText("common:statuses.uploading")).toBeInTheDocument()
    expect(capturedSignal.aborted).toBe(false)

    await user.click(cancelUploadButton)
    expect(capturedSignal.aborted).toBe(true)

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "common:buttons.cancelUpload" })
      ).not.toBeInTheDocument()
    )
    expect(screen.queryByText("common:statuses.uploading")).not.toBeInTheDocument()
    expect(saveButton()).not.toHaveAttribute("aria-disabled")

    resolveUpload("https://cdn.example/late.png")
    await Promise.resolve()
    await Promise.resolve()

    expect(mocks.patch).not.toHaveBeenCalled()
    expect(props.onSuccess).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("clears an active conflict when cancelled without the parent closing the dialog", async () => {
    mocks.patch.mockRejectedValueOnce(editConflictError())
    const user = userEvent.setup()
    const { props } = renderDialog()

    fireEvent.change(screen.getByLabelText("events:form.title_en"), {
      target: { value: "My title" },
    })
    await user.click(saveButton())
    await screen.findByRole("button", { name: "editConflict.show" })
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    await user.click(await screen.findByRole("button", { name: "common:buttons.discardChanges" }))

    expect(props.onClose).toHaveBeenCalledOnce()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(saveButton()).toBeEnabled()
  })

  it("reads conflict updates using the latest event id and language after changes", async () => {
    mocks.patch.mockRejectedValueOnce(editConflictError())
    mocks.get.mockResolvedValueOnce({
      data: { ...baseEvent, id: "evt-2", version: "v2" },
    })
    const user = userEvent.setup()
    const { rerender, client, props } = renderDialog()

    language.current = "ru"
    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} event={{ ...baseEvent, id: "evt-2", version: "v1" }} />
      </QueryClientProvider>
    )

    await user.click(saveButton())
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))

    expect(mocks.get).toHaveBeenCalledExactlyOnceWith("/events/evt-2", { params: { lang: "ru" } })
  })

  it("preserves edited campus times and latest image when saving over a newer version", async () => {
    const latest: Event = {
      ...baseEvent,
      starts_at: "2026-06-15T15:00:00.000Z",
      ends_at: "2026-06-15T17:00:00.000Z",
      image_url: "https://cdn.example/their-image.png",
      version: "v2",
    }
    mocks.patch.mockRejectedValueOnce(editConflictError()).mockResolvedValueOnce({ data: latest })
    mocks.get.mockResolvedValueOnce({ data: latest })
    const user = userEvent.setup()

    renderDialog()
    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-06-15T09:00" },
    })
    await user.click(saveButton())
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      {
        starts_at: "2026-06-15T13:00:00.000Z",
        ends_at: "2026-06-15T17:00:00.000Z",
      },
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
  })

  it("keeps latest seconds when a typed wall time matches the newer version minute", async () => {
    const latest: Event = {
      ...baseEvent,
      starts_at: "2026-06-15T15:00:30.000Z",
      ends_at: "2026-06-15T17:00:00.000Z",
      version: "v2",
    }
    mocks.patch.mockRejectedValueOnce(editConflictError()).mockResolvedValueOnce({ data: latest })
    mocks.get.mockResolvedValueOnce({ data: latest })
    const user = userEvent.setup()

    renderDialog()
    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-06-15T11:00" },
    })
    await user.click(saveButton())
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      {},
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
  })

  it("ignores a stale upload settlement after closing and reopening the dialog", async () => {
    vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:first-upload")
      .mockReturnValueOnce("blob:reopened-upload")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    let resolveFirstUpload!: (url: string) => void
    const secondUpload = new Promise<string>(() => undefined)
    mocks.uploadEventImage
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveFirstUpload = resolve
          })
      )
      .mockImplementationOnce(() => secondUpload)
    const user = userEvent.setup()
    const { rerender, client, props } = renderDialog()

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected file input")
    await user.upload(fileInput, new File([PNG_BYTES], "first.png", { type: "image/png" }))
    await screen.findByAltText("events:alt.preview")

    const form = document.querySelector("form")
    if (!form) throw new Error("Expected edit form")
    act(() => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    await screen.findByRole("button", { name: "common:buttons.cancelUpload" })
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} open={false} />
      </QueryClientProvider>
    )
    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} open={true} />
      </QueryClientProvider>
    )
    expect(
      screen.queryByRole("button", { name: "common:buttons.cancelUpload" })
    ).not.toBeInTheDocument()

    const reopenedFileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!reopenedFileInput) throw new Error("Expected file input")
    await user.upload(
      reopenedFileInput,
      new File([PNG_BYTES], "reopened.png", { type: "image/png" })
    )
    expect(await screen.findByAltText("events:alt.preview")).toHaveAttribute(
      "src",
      "blob:reopened-upload"
    )

    await user.click(saveButton())
    await screen.findByRole("button", { name: "common:buttons.cancelUpload" })
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(2)
    expect(screen.getByText("common:statuses.uploading")).toBeInTheDocument()

    await act(async () => {
      resolveFirstUpload("https://cdn.example/stale.png")
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.patch).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "common:buttons.cancelUpload" })).toBeInTheDocument()
    expect(screen.getByText("common:statuses.uploading")).toBeInTheDocument()
    expect(props.onSuccess).not.toHaveBeenCalled()
  })

  it("does not close the dialog when a pending save finishes after unmount", async () => {
    let resolvePatch!: (value: { data: Event }) => void
    const patch = new Promise<{ data: Event }>((resolve) => {
      resolvePatch = resolve
    })
    mocks.patch.mockReturnValueOnce(patch)
    const user = userEvent.setup()
    const { unmount, props } = renderDialog()

    await user.click(saveButton())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    unmount()
    await act(async () => {
      resolvePatch({ data: { ...baseEvent, version: "v2" } })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("does not close the dialog when a pending save finishes after closing and unmounting", async () => {
    let resolvePatch!: (value: { data: Event }) => void
    const patch = new Promise<{ data: Event }>((resolve) => {
      resolvePatch = resolve
    })
    mocks.patch.mockReturnValueOnce(patch)
    const user = userEvent.setup()
    const { rerender, unmount, client, props } = renderDialog()

    await user.click(saveButton())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} open={false} />
      </QueryClientProvider>
    )
    unmount()
    await act(async () => {
      resolvePatch({ data: { ...baseEvent, version: "v2" } })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("keeps a new save locked when a stale save settles after close and reopen", async () => {
    let resolveFirst!: (value: { data: Event }) => void
    let resolveSecond!: (value: { data: Event }) => void
    const firstPatch = new Promise<{ data: Event }>((resolve) => {
      resolveFirst = resolve
    })
    const secondPatch = new Promise<{ data: Event }>((resolve) => {
      resolveSecond = resolve
    })
    mocks.patch.mockReturnValueOnce(firstPatch).mockReturnValueOnce(secondPatch)
    const user = userEvent.setup()
    const { rerender, client, props } = renderDialog()

    await user.click(saveButton())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} open={false} />
      </QueryClientProvider>
    )
    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} open={true} />
      </QueryClientProvider>
    )

    const cancelButton = () => screen.getByRole("button", { name: "common:buttons.cancel" })
    await waitFor(() => expect(cancelButton()).toBeEnabled())
    expect(saveButton()).not.toHaveAttribute("aria-disabled")

    await user.click(saveButton())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(cancelButton()).toBeDisabled()

    await act(async () => {
      resolveFirst({ data: { ...baseEvent, version: "v2" } })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(cancelButton()).toBeDisabled()
    expect(props.onClose).not.toHaveBeenCalled()
    const form = saveButton().closest("form")
    if (!form) throw new Error("Expected form")
    fireEvent.submit(form)
    expect(mocks.patch).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveSecond({ data: { ...baseEvent, version: "v3" } })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce())
    expect(mocks.patch).toHaveBeenCalledTimes(2)
  })
})
