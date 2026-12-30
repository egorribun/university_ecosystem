import { fireEvent, render, screen, waitFor } from "@testing-library/react"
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

describe("EventDetailEditDialog contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    language.current = "en"
    mocks.patch.mockResolvedValue({ data: {} })
    mocks.uploadEventImage.mockResolvedValue("https://cdn.example/new.png")
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("normalizes regional English for conflict reads, patch params, and cache updates", async () => {
    language.current = "en-US"
    const stored = { ...baseEvent, is_registered: true, my_qr_token: "qr-entry" }
    const saved = { ...stored, title_en: "My title", version: "v3" }
    mocks.patch.mockRejectedValueOnce(editConflictError()).mockResolvedValueOnce({ data: saved })
    mocks.get.mockResolvedValueOnce({
      data: { ...baseEvent, speaker: "Dr. Orlova", version: "v2" },
    })

    const { client } = renderDialog({ event: stored })
    const key = ["events", "detail", "evt-1", "en"]
    client.setQueryData(key, stored)

    fireEvent.change(screen.getByLabelText("events:form.title_en"), {
      target: { value: "My title" },
    })
    fireEvent.click(saveButton())
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.show" }))

    expect(mocks.get).toHaveBeenCalledExactlyOnceWith("/events/evt-1", { params: { lang: "en" } })
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { title_en: "My title" },
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
    expect(client.getQueryData(key)).toMatchObject({
      title_en: "My title",
      version: "v3",
      is_registered: true,
      my_qr_token: "qr-entry",
    })
  })

  it("drops a picked image when the parent closes the dialog before saving", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:abandoned")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const user = userEvent.setup()
    const { rerender, client, props } = renderDialog()

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected file input")
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    expect(await screen.findByAltText("events:alt.preview")).toHaveAttribute(
      "src",
      "blob:abandoned"
    )

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} open={false} />
      </QueryClientProvider>
    )
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:abandoned")
    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} open />
      </QueryClientProvider>
    )

    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", baseEvent.image_url)
    fireEvent.click(saveButton())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
  })

  it("keeps latest timestamps with seconds untouched as originalTimes after useLatest", async () => {
    const latest: Event = {
      ...baseEvent,
      starts_at: "2026-06-15T15:00:15.000Z",
      ends_at: "2026-06-15T15:00:45.000Z",
      version: "v2",
    }
    mocks.patch.mockRejectedValueOnce(editConflictError()).mockResolvedValueOnce({ data: latest })
    mocks.get.mockResolvedValueOnce({ data: latest })

    renderDialog()
    fireEvent.change(screen.getByLabelText("events:form.title_en"), {
      target: { value: "My edit" },
    })
    fireEvent.click(saveButton())
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.show" }))
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))

    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-06-15T10:00" },
    })
    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-06-15T11:00" },
    })
    fireEvent.change(screen.getByLabelText("events:form.end"), {
      target: { value: "2026-06-15T12:00" },
    })
    fireEvent.change(screen.getByLabelText("events:form.end"), {
      target: { value: "2026-06-15T11:00" },
    })

    expect(saveButton()).toBeEnabled()
    fireEvent.click(saveButton())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      {},
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
  })

  it("clears a picked image when taking the latest version after a conflict", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:conflict-image")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const user = userEvent.setup()
    const latest: Event = {
      ...baseEvent,
      image_url: "https://cdn.example/their-image.png",
      version: "v2",
    }
    mocks.patch.mockRejectedValueOnce(editConflictError()).mockResolvedValueOnce({ data: latest })
    mocks.get.mockResolvedValueOnce({ data: latest })

    renderDialog()
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected file input")
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    expect(await screen.findByAltText("events:alt.preview")).toHaveAttribute(
      "src",
      "blob:conflict-image"
    )

    fireEvent.click(saveButton())
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.show" }))
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))

    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute(
      "src",
      "https://cdn.example/their-image.png"
    )
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)

    fireEvent.click(saveButton())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)
  })

  it("compares rebased fields as shown so retyped times keep latest dates", async () => {
    const latest: Event = {
      ...baseEvent,
      starts_at: "2026-06-15T15:00:00.000Z",
      ends_at: "2026-06-15T17:00:00.000Z",
      version: "v2",
    }
    mocks.patch.mockRejectedValueOnce(editConflictError()).mockResolvedValueOnce({ data: latest })
    mocks.get.mockResolvedValueOnce({ data: latest })

    renderDialog()
    fireEvent.change(screen.getByLabelText("events:form.title_en"), {
      target: { value: "My title" },
    })
    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-06-15T09:00" },
    })
    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-06-15T10:00" },
    })
    fireEvent.click(saveButton())
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.show" }))
    fireEvent.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { title_en: "My title" },
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
  })
})
