import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

const { mockGet, mockPatch, mockLogError } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPatch: vi.fn(),
  mockLogError: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  default: { get: mockGet, patch: mockPatch },
  resetEtagCache: vi.fn(),
}))
vi.mock("@/app/logger", () => ({
  logError: mockLogError,
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { EventAboutEditor } from "@/components/events/EventAboutEditor"
import { editConflictError } from "@/tests/helpers/editConflictError"
import type { Event } from "@/types/Event"

const baseEvent: Event = {
  id: "evt-1",
  title: "Workshop",
  title_en: "Workshop",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  created_by: "admin-1",
  created_at: "2026-05-01T10:00:00Z",
  is_active: true,
  image_url_optimized: null,
  about: "Исходное описание",
  about_en: "Initial description",
  version: "v1",
}

const makeProps = (overrides: Partial<Parameters<typeof EventAboutEditor>[0]> = {}) => ({
  event: baseEvent,
  language: "en" as const,
  canEdit: true,
  onUpdate: vi.fn(() => Promise.resolve()),
  onError: vi.fn(),
  onSuccess: vi.fn(),
  ...overrides,
})

describe("EventAboutEditor contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPatch.mockResolvedValue({ status: 200 })
    mockGet.mockResolvedValue({
      data: {
        ...baseEvent,
        about: "Чужое русское описание",
        about_en: "Their English description",
        version: "v2",
      },
    })
  })

  it("refreshes the opened version after a version-only prop update", async () => {
    const props = makeProps()
    const { rerender } = render(<EventAboutEditor {...props} />)

    rerender(<EventAboutEditor {...props} event={{ ...baseEvent, version: "v2" }} />)
    fireEvent.click(screen.getByRole("button", { name: "events:detail.sections.about.editAria" }))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Edited description" } })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(mockPatch).toHaveBeenCalledOnce())
    expect(mockPatch).toHaveBeenCalledWith(
      "/events/evt-1",
      { about_en: "Edited description" },
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("loads and describes the Russian conflict text with its label and change mark", async () => {
    const user = userEvent.setup()
    mockPatch.mockRejectedValueOnce(editConflictError())
    const onSuccess = vi.fn()
    render(<EventAboutEditor {...makeProps({ language: "ru", onSuccess })} />)

    await user.click(screen.getByRole("button", { name: "events:detail.sections.about.editAria" }))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Мое описание")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))

    expect(mockGet).toHaveBeenCalledExactlyOnceWith("/events/evt-1", { params: { lang: "ru" } })
    const notice = await screen.findByRole("region", { name: "editConflict.title" })
    expect(within(notice).getByText("Чужое русское описание")).toBeInTheDocument()
    expect(within(notice).queryByText("Their English description")).not.toBeInTheDocument()
    expect(
      within(notice).getByText("events:detail.sections.about.fieldLabel").closest("dt")
    ).toHaveTextContent("editConflict.changedMark")

    await user.click(within(notice).getByRole("button", { name: "editConflict.saveAnyway" }))
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(mockPatch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { about: "Мое описание" },
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("reports the latest conflict text as unchanged when only the version changed", async () => {
    const user = userEvent.setup()
    mockPatch.mockRejectedValueOnce(editConflictError())
    mockGet.mockResolvedValueOnce({
      data: { ...baseEvent, about_en: baseEvent.about_en, version: "v2" },
    })

    render(<EventAboutEditor {...makeProps()} />)
    await user.click(screen.getByRole("button", { name: "events:detail.sections.about.editAria" }))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "My edit" } })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.show" }))

    const notice = await screen.findByRole("region", { name: "editConflict.title" })
    expect(within(notice).getByText("editConflict.unchanged")).toBeInTheDocument()
    expect(within(notice).queryByText("editConflict.changedMark")).not.toBeInTheDocument()
  })
})
