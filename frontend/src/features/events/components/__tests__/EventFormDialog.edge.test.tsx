import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const apiMocks = vi.hoisted(() => ({
  createEvent: vi.fn(),
  uploadEventImage: vi.fn(),
  apiPatch: vi.fn(),
  logError: vi.fn(),
}))

vi.mock("@/api/events", () => ({
  createEvent: apiMocks.createEvent,
  uploadEventImage: apiMocks.uploadEventImage,
}))
vi.mock("@/api/client", () => ({
  default: {
    patch: apiMocks.apiPatch,
  },
}))
vi.mock("@/app/logger", () => ({
  logError: apiMocks.logError,
}))

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { EventFormDialog } from "../EventFormDialog"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe("EventFormDialog image upload empty URL handling", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.createEvent.mockResolvedValue({ id: "uuid-empty-url" })
    apiMocks.uploadEventImage.mockResolvedValue("   ")
    apiMocks.apiPatch.mockResolvedValue({ data: {} })
  })

  it("shows upload failure alert, keeps the dialog open on blank upload URL, and retries without recreating the event", async () => {
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const user = userEvent.setup()
    const i18n = createLazyI18n({ events: enEvents, common: enCommon })

    render(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="UTC">
          <EventFormDialog open language="en" onClose={onClose} onSuccess={onSuccess} />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )

    await user.type(screen.getByLabelText(enEvents.form.title_en), "Spring Symposium")
    await user.type(screen.getByLabelText(enEvents.form.location_en), "Auditorium 1")
    fireEvent.change(screen.getByLabelText(enEvents.form.start), {
      target: { value: "2026-12-01T10:00" },
    })
    fireEvent.change(screen.getByLabelText(enEvents.form.end), {
      target: { value: "2026-12-01T11:00" },
    })

    const imageGroup = screen.getByRole("group", { name: enEvents.form.image })
    const fileInput = imageGroup.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    const coverFile = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    fireEvent.change(fileInput!, { target: { files: [coverFile] } })
    await screen.findByAltText(enEvents.alt.preview)

    await user.click(screen.getByRole("button", { name: enCommon.buttons.create }))

    expect(await screen.findByRole("alert")).toHaveTextContent(enEvents.detail.upload.errors.failed)
    expect(apiMocks.createEvent).toHaveBeenCalledOnce()
    expect(apiMocks.uploadEventImage).toHaveBeenCalledWith(
      coverFile,
      "uuid-empty-url",
      expect.any(AbortSignal)
    )
    expect(apiMocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    // Retrying after upload recovers attaches the image to the existing event without recreating it.
    apiMocks.uploadEventImage.mockResolvedValueOnce("https://cdn.example.edu/cover.png")
    await user.click(screen.getByRole("button", { name: enCommon.buttons.create }))

    expect(apiMocks.createEvent).toHaveBeenCalledOnce()
    expect(apiMocks.apiPatch).toHaveBeenCalledWith(
      "/events/uuid-empty-url",
      {
        image_url: "https://cdn.example.edu/cover.png",
        is_active: true,
      },
      { signal: expect.any(AbortSignal) }
    )
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })
})
