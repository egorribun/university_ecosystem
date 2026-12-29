import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ patch: vi.fn(), uploadEventImage: vi.fn() }))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ru" } }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "America/New_York",
}))
vi.mock("@/api/events", () => ({ uploadEventImage: mocks.uploadEventImage }))
vi.mock("@/api/client", () => ({ default: { patch: mocks.patch }, resetEtagCache: vi.fn() }))
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))

import { EventDetailEditDialog } from "@/components/events/EventDetailEditDialog"
import type { Event } from "@/types/Event"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const event: Event = {
  id: "evt-1",
  title: "Workshop",
  title_en: "Workshop",
  description: "Hands-on.",
  location: "Room 305",
  event_type: "workshop",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  created_by: "u1",
  created_at: "2026-05-01T10:00:00Z",
  is_active: true,
  speaker: "Dr. Ivanova",
  image_url: "",
  image_url_optimized: null,
}

const onClose = vi.fn()

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <EventDetailEditDialog
        open
        event={event}
        onClose={onClose}
        onSuccess={vi.fn()}
        onError={vi.fn()}
      />
    </QueryClientProvider>
  )
}

const field = (name: string) => screen.getByLabelText(`events:form.${name}`)
const button = (name: string) => screen.getByRole("button", { name })
const question = () => screen.queryByRole("alertdialog")

async function close(user: ReturnType<typeof userEvent.setup>, way: string) {
  if (way === "Escape") return user.keyboard("{Escape}")
  if (way === "Cancel") return user.click(button("common:buttons.cancel"))
  // The backdrop is the dialog's click-outside surface.
  return user.click(screen.getAllByRole("presentation")[0]!.firstElementChild as HTMLElement)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.patch.mockResolvedValue({ data: {} })
})

describe("closing the event edit form", () => {
  it.each(["Escape", "Cancel", "a click outside"])(
    "closes an untouched form at once on %s",
    async (way) => {
      const user = userEvent.setup()
      renderDialog()

      await close(user, way)

      expect(onClose).toHaveBeenCalledOnce()
      expect(question()).not.toBeInTheDocument()
    }
  )

  it.each(["Escape", "Cancel", "a click outside"])(
    "asks on %s once a field was changed",
    async (way) => {
      const user = userEvent.setup()
      renderDialog()
      await user.type(field("speaker"), " and Dr. Petrova")

      await close(user, way)

      expect(question()).toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()
      await user.click(button("common:buttons.keepEditing"))
      expect(field("speaker")).toHaveValue("Dr. Ivanova and Dr. Petrova")
    }
  )

  it("closes without saving once the changes are discarded", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field("speaker"), "!")

    await user.keyboard("{Escape}")
    await user.click(button("common:buttons.discardChanges"))

    expect(onClose).toHaveBeenCalledOnce()
    expect(mocks.patch).not.toHaveBeenCalled()
    expect(field("speaker")).toHaveValue("Dr. Ivanova")
  })

  it("gives the focus back to the button that opened the editor once discarded", async () => {
    const user = userEvent.setup()
    function Page() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            edit event
          </button>
          <EventDetailEditDialog
            open={open}
            event={event}
            onClose={() => setOpen(false)}
            onSuccess={vi.fn()}
            onError={vi.fn()}
          />
        </>
      )
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page />
      </QueryClientProvider>
    )
    await user.click(button("edit event"))
    await user.type(field("speaker"), "!")
    await user.keyboard("{Escape}")

    await user.click(button("common:buttons.discardChanges"))

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() => expect(button("edit event")).toHaveFocus())
  })

  it("asks about a picked image", async () => {
    const user = userEvent.setup()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:picked")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    renderDialog()
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    await screen.findByAltText("events:alt.preview")

    await user.keyboard("{Escape}")

    expect(question()).toBeInTheDocument()
    vi.restoreAllMocks()
  })

  it.each(["start", "end"])("asks about a changed %s time", async (name) => {
    const user = userEvent.setup()
    renderDialog()
    fireEvent.change(field(name), { target: { value: "2026-06-15T11:00" } })

    await user.keyboard("{Escape}")

    expect(question()).toBeInTheDocument()
  })

  it("asks nothing when a time is typed back to what it was", async () => {
    const user = userEvent.setup()
    renderDialog()
    fireEvent.change(field("start"), { target: { value: "2026-06-15T09:00" } })
    fireEvent.change(field("start"), { target: { value: "2026-06-15T10:00" } })

    await user.keyboard("{Escape}")

    expect(question()).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("stays open and asks nothing while the save runs", async () => {
    const user = userEvent.setup()
    let finish!: () => void
    mocks.patch.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ data: {} })
      })
    )
    renderDialog()
    await user.type(field("speaker"), "!")
    await user.click(button("common:buttons.save"))
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    await user.keyboard("{Escape}")
    await close(user, "a click outside")

    expect(onClose).not.toHaveBeenCalled()
    expect(question()).not.toBeInTheDocument()
    finish()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })
})
