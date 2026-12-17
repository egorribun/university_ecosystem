import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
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
import { EventFormDialog } from "../EventFormDialog"

describe("EventFormDialog image upload empty URL handling", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.createEvent.mockResolvedValue({ id: "uuid-empty-url" })
    apiMocks.uploadEventImage.mockResolvedValue("   ")
    apiMocks.apiPatch.mockResolvedValue({ data: {} })
  })

  it("logs a descriptive empty-URL error, refreshes the created event, and keeps the dialog open for retry", async () => {
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const user = userEvent.setup()

    render(
      <CampusTimezoneProvider timeZone="UTC">
        <EventFormDialog open language="en" onClose={onClose} onSuccess={onSuccess} />
      </CampusTimezoneProvider>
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
    const coverFile = new File(["cover-bytes"], "cover.png", { type: "image/png" })
    fireEvent.change(fileInput!, { target: { files: [coverFile] } })

    await user.click(screen.getByRole("button", { name: enCommon.buttons.create }))

    expect(await screen.findByRole("alert")).toHaveTextContent(enEvents.detail.upload.errors.failed)
    expect(apiMocks.createEvent).toHaveBeenCalledOnce()
    expect(apiMocks.uploadEventImage).toHaveBeenCalledWith(coverFile, "uuid-empty-url")
    expect(apiMocks.apiPatch).not.toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    expect(apiMocks.logError).toHaveBeenCalledTimes(1)
    const [prefix, loggedError] = apiMocks.logError.mock.calls[0] ?? []
    expect(prefix).toBe("[EventFormDialog] event image attach failed:")
    expect(loggedError).toBeInstanceOf(Error)
    expect((loggedError as Error).message).toBe("Image upload returned an empty URL")
  })
})
