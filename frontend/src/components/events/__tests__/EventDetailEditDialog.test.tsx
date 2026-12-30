import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { beforeEach, describe, it, expect, vi } from "vitest"
import { waitFor } from "@testing-library/react"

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
const { campusTimezone } = vi.hoisted(() => ({
  campusTimezone: { current: "America/New_York" as string | null },
}))
vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => campusTimezone.current,
}))
const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  uploadEventImage: vi.fn(),
  logError: vi.fn(),
}))
vi.mock("@/api/events", () => ({ uploadEventImage: mocks.uploadEventImage }))
vi.mock("@/api/client", () => ({
  default: { get: mocks.get, patch: mocks.patch },
  resetEtagCache: vi.fn(),
  registerSigningKeyAccessor: vi.fn(),
}))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import { EventDetailEditDialog } from "@/components/events/EventDetailEditDialog"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { editConflictError } from "@/tests/helpers/editConflictError"
import * as eventDateTime from "@/utils/eventDateTime"
import type { Event } from "@/types/Event"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const baseEvent: Event = {
  id: "evt-1",
  title: "React 19 Patterns Workshop",
  title_en: "React 19 Patterns Workshop",
  description: "A hands-on deep dive into React 19 concurrent features.",
  location: "ГУК-305",
  event_type: "workshop",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  created_by: "u1",
  created_at: "2026-05-01T10:00:00Z",
  is_active: true,
  speaker: "Dr. Ivanova",
  image_url: "https://picsum.photos/seed/event-detail-edit/800/400",
  image_url_optimized: null,
}

const baseProps = {
  open: true,
  onClose: vi.fn(),
  event: baseEvent,
  onSuccess: vi.fn(),
  onError: vi.fn(),
}

function renderDialog(props = baseProps) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <EventDetailEditDialog {...props} />
    </QueryClientProvider>
  )
  return { ...view, client }
}

describe("EventDetailEditDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    language.current = "en"
    campusTimezone.current = "America/New_York"
    mocks.patch.mockResolvedValue({ data: {} })
    mocks.uploadEventImage.mockResolvedValue("")
  })

  it("renders the edit dialog when open", () => {
    renderDialog()
    const dialog = screen.getByRole("dialog")
    expect(dialog).toBeInTheDocument()
    expect(dialog.querySelectorAll("input,textarea").length).toBeGreaterThan(0)
    expect(useTranslationMock).toHaveBeenCalledWith(["events", "common"])
    expect(screen.getByLabelText("events:form.title_en")).toHaveValue(baseEvent.title_en)
    expect(screen.getByLabelText("events:form.description_en")).toHaveValue("")
    expect(screen.getByLabelText("events:form.location_en")).toHaveValue("")
    expect(screen.getByLabelText("events:form.start")).toHaveValue("2026-06-15T10:00")
    expect(screen.getByLabelText("events:form.end")).toHaveValue("2026-06-15T12:00")
  })

  it("opens with the latest event instead of a draft captured before a refetch", async () => {
    language.current = "ru"
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderWith = (props: typeof baseProps) => (
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} />
      </QueryClientProvider>
    )
    const { rerender } = render(
      renderWith({ ...baseProps, open: false, event: { ...baseEvent, about: "Old about" } })
    )
    // The About section was edited inline and the detail query refetched.
    const refreshed = { ...baseEvent, about: "New about", speaker: "Dr. Petrova" }
    rerender(renderWith({ ...baseProps, open: false, event: refreshed }))
    rerender(renderWith({ ...baseProps, open: true, event: refreshed }))

    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("Dr. Petrova")
    await userEvent.setup().click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(mocks.patch).toHaveBeenCalled())
    // Nothing was typed, so the refreshed values are not written back.
    expect(mocks.patch.mock.calls[0]).toStrictEqual([
      "/events/evt-1",
      {},
      { headers: {}, params: { lang: "ru" } },
    ])
  })

  it("discards an unsaved draft when closed while mounted and resets to the current event on reopen", async () => {
    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderWith = (props: typeof baseProps) => (
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...props} />
      </QueryClientProvider>
    )
    const { rerender } = render(renderWith({ ...baseProps, open: true, event: baseEvent }))

    const titleInput = screen.getByLabelText("events:form.title_en")
    await user.clear(titleInput)
    await user.type(titleInput, "Unsaved draft title")
    expect(titleInput).toHaveValue("Unsaved draft title")

    rerender(renderWith({ ...baseProps, open: false, event: baseEvent }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    const currentEvent = { ...baseEvent, title_en: "Current event title" }
    rerender(renderWith({ ...baseProps, open: true, event: currentEvent }))
    expect(screen.getByLabelText("events:form.title_en")).toHaveValue("Current event title")
  })

  it("drops unsaved edits when the dialog is closed and opened again", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderWith = (open: boolean) => (
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...baseProps} open={open} />
      </QueryClientProvider>
    )
    const { rerender } = render(renderWith(true))
    fireEvent.change(screen.getByLabelText("events:form.speaker"), {
      target: { value: "Unsaved speaker" },
    })
    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("Unsaved speaker")

    rerender(renderWith(false))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    rerender(renderWith(true))

    expect(screen.getByLabelText("events:form.speaker")).toHaveValue(baseEvent.speaker)
    expect(mocks.patch).not.toHaveBeenCalled()
  })

  it("does not render the dialog when closed", () => {
    renderDialog({ ...baseProps, open: false })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("normalizes nullable event fields and falls back to localized title/location", () => {
    const sparseEvent = {
      ...baseEvent,
      title: "",
      title_en: "Fallback title",
      description: null,
      description_en: null,
      event_type: null,
      event_type_en: null,
      location: "",
      location_en: "Fallback location",
      starts_at: null,
      ends_at: null,
      speaker: null,
      image_url: null,
      about: null,
      about_en: null,
    } as unknown as Event

    const { unmount } = renderDialog({ ...baseProps, event: sparseEvent })
    expect(screen.getByDisplayValue("Fallback title")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Fallback location")).toBeInTheDocument()
    expect(screen.getByLabelText("events:form.description_en")).toHaveValue("")
    expect(screen.getByLabelText("events:form.type_en")).toHaveValue("")
    expect(screen.getByLabelText("events:form.start")).toHaveValue("")
    expect(screen.getByLabelText("events:form.end")).toHaveValue("")
    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("")

    unmount()
    renderDialog({
      ...baseProps,
      event: {
        ...sparseEvent,
        title: null,
        title_en: null,
        location: null,
        location_en: null,
      } as unknown as Event,
    })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("preserves every localized value from a complete event payload", async () => {
    language.current = "ru"
    const localizedEvent = {
      ...baseEvent,
      title_en: "English title",
      description_en: "English description",
      event_type_en: "English type",
      location_en: "English room",
      starts_at: "2026-07-01T09:00:00Z",
      ends_at: "2026-07-01T10:00:00Z",
      speaker: "English speaker",
      about: "Russian about",
      about_en: "English about",
    }

    renderDialog({ ...baseProps, event: localizedEvent })
    expect(screen.getByLabelText("events:form.title")).toHaveValue(baseEvent.title)
    expect(screen.getByLabelText("events:form.description")).toHaveValue(baseEvent.description)
    expect(screen.getByLabelText("events:form.type")).toHaveValue(baseEvent.event_type)
    expect(screen.getByLabelText("events:form.location")).toHaveValue(baseEvent.location)
    expect(screen.getByLabelText("events:form.start")).toHaveValue("2026-07-01T05:00")
    expect(screen.getByLabelText("events:form.end")).toHaveValue("2026-07-01T06:00")
    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("English speaker")

    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(mocks.patch).toHaveBeenCalled())
    expect(mocks.patch.mock.calls[0]).toStrictEqual([
      "/events/evt-1",
      {},
      { headers: {}, params: { lang: "ru" } },
    ])
  })

  it("omits localized source fields from English saves and excludes response id", async () => {
    const localizedEvent = {
      ...baseEvent,
      title: "Localized English title",
      title_en: "English source title",
      description: "Localized English description",
      description_en: "English source description",
      event_type: "English display type",
      event_type_en: "English source type",
      location: "English display location",
      location_en: "English source location",
      about: "Localized English about",
      about_en: "English source about",
    }
    renderDialog({ ...baseProps, event: localizedEvent })

    for (const [label, value] of [
      ["title_en", "New English title"],
      ["description_en", "New English description"],
      ["type_en", "New English type"],
      ["location_en", "New English location"],
    ]) {
      fireEvent.change(screen.getByLabelText(`events:form.${label}`), { target: { value } })
    }
    await userEvent.setup().click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())
    expect(mocks.patch.mock.calls[0]?.[1]).toStrictEqual({
      title_en: "New English title",
      description_en: "New English description",
      event_type_en: "New English type",
      location_en: "New English location",
    })
  })

  it("serializes changed campus wall times to UTC and blocks a DST gap", async () => {
    const user = userEvent.setup()
    const editView = renderDialog()
    expect(screen.getByLabelText("events:form.start")).toHaveValue("2026-06-15T10:00")

    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-06-16T10:30" },
    })
    fireEvent.change(screen.getByLabelText("events:form.end"), {
      target: { value: "2026-06-16T11:30" },
    })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())
    expect(mocks.patch).toHaveBeenCalledWith(
      "/events/evt-1",
      expect.objectContaining({
        starts_at: "2026-06-16T14:30:00.000Z",
        ends_at: "2026-06-16T15:30:00.000Z",
      }),
      { headers: {}, params: { lang: "en" } }
    )

    editView.unmount()
    mocks.patch.mockClear()
    const gapEvent = { ...baseEvent, starts_at: "2026-03-08T06:00:00.000Z" }
    const gapView = renderDialog({ ...baseProps, event: gapEvent })
    fireEvent.change(screen.getByLabelText("events:form.start"), {
      target: { value: "2026-03-08T02:30" },
    })
    expect(screen.getByText("events:form.errors.nonexistentCampusTime")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
    expect(mocks.patch).not.toHaveBeenCalled()
    gapView.unmount()
  })

  it("blocks edit saves when the server campus timezone is unavailable", () => {
    campusTimezone.current = null
    renderDialog()
    expect(screen.getAllByText("events:form.errors.campusTimezoneUnavailable")).toHaveLength(2)
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
  })

  it("preserves non-null optional description and type values while normalizing nulls", async () => {
    language.current = "ru"
    const localizedEvent = {
      ...baseEvent,
      description: "Russian description",
      description_en: "English description",
      event_type: "lecture",
      event_type_en: "Lecture",
    }
    renderDialog({ ...baseProps, event: localizedEvent })

    expect(screen.getByLabelText("events:form.description")).toHaveValue("Russian description")
    expect(screen.getByLabelText("events:form.type")).toHaveValue("lecture")

    const user = userEvent.setup()
    await user.type(screen.getByLabelText("events:form.type"), " series")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())
    expect(mocks.patch.mock.calls[0]?.[1]).toStrictEqual({ event_type: "lecture series" })
  })

  it("fires onClose when the cancel button is clicked", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderDialog({ ...baseProps, onClose })
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("saves the draft, invalidates detail/list queries, and reports success", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const invalidateQueries = vi.spyOn(QueryClient.prototype, "invalidateQueries")
    try {
      renderDialog({ ...baseProps, onClose, onSuccess })

      await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

      await waitFor(() =>
        expect(onSuccess).toHaveBeenCalledWith("events:card.messages.saveSuccess")
      )
      expect(mocks.patch.mock.calls[0]).toStrictEqual([
        "/events/evt-1",
        {},
        { headers: {}, params: { lang: "en" } },
      ])
      expect(onClose).toHaveBeenCalledOnce()
      expect(invalidateQueries).toHaveBeenNthCalledWith(1, {
        queryKey: ["events", "detail", baseEvent.id],
      })
      expect(invalidateQueries).toHaveBeenNthCalledWith(2, { queryKey: ["events", "list"] })
      // The dashboard's events widget lists events under its own key.
      expect(invalidateQueries).toHaveBeenNthCalledWith(3, { queryKey: ["dashboard", "events"] })
    } finally {
      invalidateQueries.mockRestore()
    }
  })

  it("closes on the server's answer, not on the lists being fetched again", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const { client } = renderDialog({ ...baseProps, onClose, onSuccess })
    // A refetch pauses when the connection drops after the save, and never settles.
    const invalidate = vi.spyOn(client, "invalidateQueries").mockReturnValue(new Promise(() => {}))

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onSuccess).toHaveBeenCalledWith("events:card.messages.saveSuccess")
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["events", "detail", baseEvent.id] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["events", "list"] })
  })

  it("shows what the server took and saves over that version while the refetch waits", async () => {
    const user = userEvent.setup()
    const stored = { ...baseEvent, version: "1", is_registered: true, my_qr_token: "qr-token" }
    // What a PATCH answers: the new record, without the caller's own registration.
    mocks.patch.mockResolvedValue({
      data: {
        ...stored,
        speaker: "Dr. Petrova",
        version: "2",
        is_registered: null,
        my_qr_token: null,
      },
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const key = ["events", "detail", "evt-1", "en"]
    client.setQueryData(key, stored)
    function Page({ open }: { open: boolean }) {
      // The page's own query: after the save its refetch never answers.
      const { data } = useQuery({
        queryKey: key,
        queryFn: () => new Promise<typeof stored>(() => {}),
        staleTime: Number.POSITIVE_INFINITY,
      })
      return data ? <EventDetailEditDialog {...baseProps} open={open} event={data} /> : null
    }
    const renderWith = (open: boolean) => (
      <QueryClientProvider client={client}>
        <Page open={open} />
      </QueryClientProvider>
    )
    const { rerender } = render(renderWith(true))

    fireEvent.change(screen.getByLabelText("events:form.speaker"), {
      target: { value: "Dr. Petrova" },
    })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(baseProps.onClose).toHaveBeenCalledOnce())

    expect(mocks.patch.mock.calls[0]?.[2]).toStrictEqual({
      headers: { "If-Match": '"1"' },
      params: { lang: "en" },
    })
    expect(client.getQueryData(key)).toMatchObject({
      speaker: "Dr. Petrova",
      version: "2",
      is_registered: true,
      my_qr_token: "qr-token",
    })
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)

    rerender(renderWith(false))
    rerender(renderWith(true))
    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("Dr. Petrova")
    fireEvent.change(screen.getByLabelText("events:form.speaker"), {
      target: { value: "Dr. Sidorova" },
    })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.patch.mock.calls[1]?.[1]).toStrictEqual({ speaker: "Dr. Sidorova" })
    expect(mocks.patch.mock.calls[1]?.[2]).toStrictEqual({
      headers: { "If-Match": '"2"' },
      params: { lang: "en" },
    })
  })

  it("uploads a replacement image and revokes its preview URL on close", async () => {
    const user = userEvent.setup()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadEventImage.mockResolvedValue("https://cdn.example/new.png")
    const { unmount } = renderDialog()
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })

    expect(fileInput).not.toBeNull()
    await user.upload(fileInput!, file)
    await waitFor(() => expect(createObjectUrl).toHaveBeenCalledWith(file))
    expect(screen.getByAltText("events:alt.preview")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() =>
      expect(mocks.uploadEventImage).toHaveBeenCalledWith(file, "evt-1", expect.any(AbortSignal))
    )
    expect(mocks.patch).toHaveBeenCalledWith(
      "/events/evt-1",
      expect.objectContaining({ image_url: "https://cdn.example/new.png" }),
      { headers: {}, params: { lang: "en" } }
    )
    unmount()
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:preview")
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it("exposes image upload pending state and clears it after the upload resolves", async () => {
    let resolveUpload!: (url: string) => void
    let resolvePatch!: (value: unknown) => void
    mocks.patch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve
        })
    )
    mocks.uploadEventImage.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveUpload = resolve
      })
    )
    const user = userEvent.setup()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pending")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      renderDialog()
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(input, new File([PNG_BYTES], "pending.png", { type: "image/png" }))
      await screen.findByAltText("events:alt.preview")
      await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await waitFor(() => expect(screen.getByText("common:statuses.uploading")).toBeInTheDocument())

      resolveUpload("https://cdn.example/pending.png")
      await waitFor(() => expect(screen.getByText("events:form.replaceImage")).toBeInTheDocument())
      expect(mocks.uploadEventImage).toHaveBeenCalledOnce()
      expect(mocks.patch).toHaveBeenCalledWith(
        "/events/evt-1",
        expect.objectContaining({ image_url: "https://cdn.example/pending.png" }),
        { headers: {}, params: { lang: "en" } }
      )
      expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", "blob:pending")

      resolvePatch({ data: {} })
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()
      )
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("reports save failures without closing the dialog", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onError = vi.fn()
    mocks.patch.mockRejectedValue(new Error("server unavailable"))
    renderDialog({ ...baseProps, onClose, onError })

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(onError).toHaveBeenCalledWith("events:card.messages.saveFailure"))
    expect(onClose).not.toHaveBeenCalled()
    expect(mocks.logError).toHaveBeenCalledWith(
      "[EventDetailEditDialog] Save failed:",
      expect.any(Error)
    )
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()
  })

  it("updates English fields without sending the path-only id or localized source fields", async () => {
    const user = userEvent.setup()
    renderDialog()

    const title = screen.getByLabelText("events:form.title_en")
    const location = screen.getByLabelText("events:form.location_en")
    await user.clear(title)
    await user.type(title, "Updated English title")
    await user.clear(location)
    await user.type(location, "Updated room")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(mocks.patch).toHaveBeenCalled())
    expect(mocks.patch).toHaveBeenCalledWith(
      "/events/evt-1",
      expect.objectContaining({
        title_en: "Updated English title",
        location_en: "Updated room",
      }),
      { headers: {}, params: { lang: "en" } }
    )
    const update = mocks.patch.mock.calls.at(-1)?.[1] as Record<string, unknown>
    expect(update).not.toHaveProperty("id")
    expect(update).not.toHaveProperty("title")
    expect(update).not.toHaveProperty("description")
    expect(update).not.toHaveProperty("location")
    expect(update).not.toHaveProperty("event_type")
  })

  it("resets edited values when cancelled without a parent remount", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderDialog({ ...baseProps, onClose })

    const title = screen.getByLabelText("events:form.title_en")
    await user.clear(title)
    await user.type(title, "Unsaved title")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(
      screen.getByRole("alertdialog", { name: "common:dialogs.unsavedChanges.title" })
    ).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(title).toHaveValue(baseEvent.title)
  })

  it("discards a picked image and its preview when cancelled without a parent remount", async () => {
    const user = userEvent.setup()
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:discarded")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    renderDialog()
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    expect(await screen.findByAltText("events:alt.preview")).toHaveAttribute(
      "src",
      "blob:discarded"
    )

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(
      screen.getByRole("alertdialog", { name: "common:dialogs.unsavedChanges.title" })
    ).toBeInTheDocument()
    expect(baseProps.onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", baseEvent.image_url)
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())
    expect(mocks.uploadEventImage).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it("keeps the save action disabled while the patch request is pending", async () => {
    let resolvePatch!: (value: unknown) => void
    const pendingPatch = new Promise((resolve) => {
      resolvePatch = resolve
    })
    mocks.patch.mockImplementationOnce(() => pendingPatch)
    const user = userEvent.setup()
    renderDialog()

    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })
    await user.click(saveButton)
    // Busy, not disabled: it keeps focus while the request is pending.
    expect(saveButton).toHaveAttribute("aria-disabled", "true")
    expect(saveButton).toHaveAttribute("aria-busy", "true")
    await user.click(saveButton)
    expect(mocks.patch).toHaveBeenCalledOnce()

    resolvePatch({ data: {} })
    await waitFor(() => expect(saveButton).not.toHaveAttribute("aria-disabled"))
    expect(saveButton).toBeEnabled()
  })

  it("refreshes the reset baseline when the event prop changes", async () => {
    const user = userEvent.setup()
    const { rerender } = renderDialog()
    const updatedEvent = {
      ...baseEvent,
      id: "evt-2",
      title_en: "Updated event title",
    }

    rerender(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <EventDetailEditDialog {...baseProps} event={updatedEvent} />
      </QueryClientProvider>
    )
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByLabelText("events:form.title_en")).toHaveValue("Updated event title")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith(
        "/events/evt-2",
        {},
        { headers: {}, params: { lang: "en" } }
      )
    )
  })

  it("reports image upload failures and does not issue a patch", async () => {
    const user = userEvent.setup()
    const onError = vi.fn()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:failed")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadEventImage.mockRejectedValueOnce(new Error("upload failed"))

    try {
      renderDialog({ ...baseProps, onError })
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(input, new File([PNG_BYTES], "failed.png", { type: "image/png" }))
      await screen.findByAltText("events:alt.preview")
      await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

      await waitFor(() => expect(onError).toHaveBeenCalledWith("events:card.messages.saveFailure"))
      expect(mocks.patch).not.toHaveBeenCalled()
      expect(screen.queryByText("common:statuses.uploading")).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: "common:buttons.save" })).not.toHaveAttribute(
        "aria-disabled"
      )
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("revalidates the campus timezone inside the save handler", () => {
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const onError = vi.fn()
    renderDialog({ ...baseProps, onClose, onSuccess, onError })

    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })
    expect(saveButton).toBeEnabled()
    const unavailableTimezone = eventDateTime.resolveCampusEventDateRange(
      "2026-06-15T10:00",
      "2026-06-15T12:00",
      null,
      { startsAt: baseEvent.starts_at, endsAt: baseEvent.ends_at }
    )
    const resolveRange = vi
      .spyOn(eventDateTime, "resolveCampusEventDateRange")
      .mockReturnValueOnce(unavailableTimezone)
    try {
      fireEvent.click(saveButton)
      expect(resolveRange).toHaveBeenCalledTimes(1)
    } finally {
      resolveRange.mockRestore()
    }

    expect(mocks.patch).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("clears the selected image and preview after saving so reopening does not re-upload it", async () => {
    const user = userEvent.setup()
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:uploaded-once")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    mocks.uploadEventImage.mockResolvedValue("https://cdn.example/new-cover.jpg")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderWith = (open: boolean) => (
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...baseProps} open={open} />
      </QueryClientProvider>
    )

    try {
      const { rerender } = render(renderWith(true))
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(input, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
      await screen.findByAltText("events:alt.preview")
      await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1))

      // Reopen dialog and save again without choosing a new file -> upload must NOT re-run.
      rerender(renderWith(false))
      rerender(renderWith(true))
      await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
      expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)
      expect(revokeObjectUrl).toHaveBeenCalledWith("blob:uploaded-once")
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })
})

describe("EventDetailEditDialog saves only what was changed", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    language.current = "en"
    campusTimezone.current = "America/New_York"
    mocks.patch.mockResolvedValue({ data: {} })
  })

  /** The body as the server reads it: JSON drops undefined keys. */
  async function savedBody() {
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())
    return JSON.parse(JSON.stringify(mocks.patch.mock.calls[0]?.[1])) as Record<string, unknown>
  }

  const save = () => screen.getByRole("button", { name: "common:buttons.save" })
  const fill = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } })

  it("sends nothing from an untouched form", async () => {
    renderDialog()

    fireEvent.click(save())

    expect(await savedBody()).toStrictEqual({})
  })

  it("sends the one edited field and leaves what changed elsewhere meanwhile", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderWith = (event: Event) => (
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...baseProps} event={event} />
      </QueryClientProvider>
    )
    const { rerender } = render(renderWith(baseEvent))

    fill("events:form.title_en", "New title")
    // A refetch brings another editor's values while the form is open.
    rerender(
      renderWith({ ...baseEvent, speaker: "Dr. Petrova", starts_at: "2026-06-15T13:00:00Z" })
    )
    fireEvent.click(save())

    expect(await savedBody()).toStrictEqual({ title_en: "New title" })
  })

  it.each([
    ["events:form.start", "2026-06-15T09:00", "2026-06-15T13:00:00.000Z", baseEvent.ends_at],
    ["events:form.end", "2026-06-15T13:00", baseEvent.starts_at, "2026-06-15T17:00:00.000Z"],
  ])("sends both instants when %s was changed", async (label, value, startsAt, endsAt) => {
    renderDialog()

    fill(label, value)
    fireEvent.click(save())

    expect(await savedBody()).toStrictEqual({ starts_at: startsAt, ends_at: endsAt })
  })

  it("sends no dates once a changed time is typed back", async () => {
    renderDialog()

    fill("events:form.start", "2026-06-15T09:00")
    fill("events:form.start", "2026-06-15T10:00")
    fireEvent.click(save())

    expect(await savedBody()).toStrictEqual({})
  })
})

describe("EventDetailEditDialog - somebody else saved first", () => {
  const theirs: Event = {
    ...baseEvent,
    title_en: "Their title",
    speaker: "Dr. Petrova",
    version: "v2",
  }
  const save = () => screen.getByRole("button", { name: "common:buttons.save" })
  const title = () => screen.getByLabelText("events:form.title_en")

  beforeEach(() => {
    vi.clearAllMocks()
    language.current = "en"
    campusTimezone.current = "America/New_York"
    mocks.patch.mockReset().mockResolvedValue({ data: {} })
    mocks.patch.mockRejectedValueOnce(editConflictError())
    mocks.get.mockReset().mockResolvedValue({ data: theirs })
  })

  async function refuseSave() {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onError = vi.fn()
    const view = renderDialog({
      ...baseProps,
      event: { ...baseEvent, version: "v1" },
      onClose,
      onError,
    })
    fireEvent.change(title(), { target: { value: "My title" } })
    await user.click(save())
    await screen.findByRole("button", { name: "editConflict.show" })
    return { ...view, user, onClose, onError }
  }

  it("keeps the typed text and waits for a choice", async () => {
    const { onClose, onError } = await refuseSave()

    expect(mocks.patch).toHaveBeenCalledExactlyOnceWith(
      "/events/evt-1",
      { title_en: "My title" },
      { headers: { "If-Match": '"v1"' }, params: { lang: "en" } }
    )
    expect(title()).toHaveValue("My title")
    expect(save()).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it("saves the typed field over the version it has shown", async () => {
    const { user, onClose } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith("/events/evt-1", { params: { lang: "en" } })
    expect(await screen.findByText("Dr. Petrova")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    // Only the typed field is written: the other editor's speaker stays.
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { title_en: "My title" },
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
  })

  it("reuses the uploaded image when saving anyway after a conflict", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mine")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      const user = userEvent.setup()
      const onClose = vi.fn()
      mocks.uploadEventImage.mockResolvedValue("https://cdn.example/mine.png")
      mocks.get.mockResolvedValue({
        data: { ...theirs, image_url: "https://cdn.example/theirs.png" },
      })
      renderDialog({
        ...baseProps,
        event: { ...baseEvent, version: "v1" },
        onClose,
      })

      fireEvent.change(title(), { target: { value: "My title" } })
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(fileInput, new File([PNG_BYTES], "mine.png", { type: "image/png" }))
      await waitFor(() =>
        expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", "blob:mine")
      )
      await user.click(save())
      await screen.findByRole("button", { name: "editConflict.show" })
      expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)

      await user.click(screen.getByRole("button", { name: "editConflict.show" }))
      expect(await screen.findByText("Dr. Petrova")).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)
      expect(mocks.patch).toHaveBeenCalledTimes(2)
      expect(mocks.patch).toHaveBeenLastCalledWith(
        "/events/evt-1",
        { title_en: "My title", image_url: "https://cdn.example/mine.png" },
        { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
      )
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("takes the new version into the form when asked to", async () => {
    const { user } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))

    expect(screen.getByRole("status")).toHaveTextContent("editConflict.replaced")
    expect(title()).toHaveValue("Their title")
    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("Dr. Petrova")
    await user.click(save())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2))
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      {},
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
  })

  it("clears an active conflict when the parent closes and reopens the dialog", async () => {
    const view = await refuseSave()
    expect(screen.getByRole("alert")).toBeInTheDocument()

    view.rerender(
      <QueryClientProvider client={view.client}>
        <EventDetailEditDialog
          {...baseProps}
          open={false}
          event={{ ...baseEvent, version: "v1" }}
        />
      </QueryClientProvider>
    )
    view.rerender(
      <QueryClientProvider client={view.client}>
        <EventDetailEditDialog {...baseProps} open event={{ ...baseEvent, version: "v1" }} />
      </QueryClientProvider>
    )

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
  })

  it("clears the conflict so a non-conflict save failure can be retried", async () => {
    const { user, onError } = await refuseSave()
    mocks.patch.mockRejectedValueOnce(new Error("offline"))

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(onError).toHaveBeenCalledWith("events:card.messages.saveFailure"))
    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("Dr. Petrova")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
    await user.click(save())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(3))
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { title_en: "My title" },
      { headers: { "If-Match": '"v2"' }, params: { lang: "en" } }
    )
  })
})

describe("EventDetailEditDialog async lifecycle guards", () => {
  const save = () => screen.getByRole("button", { name: "common:buttons.save" })
  const title = () => screen.getByLabelText("events:form.title_en")

  const createDeferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  const settleMicrotasks = async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    language.current = "en"
    campusTimezone.current = "America/New_York"
    mocks.patch.mockReset().mockResolvedValue({ data: {} })
    mocks.uploadEventImage.mockReset().mockResolvedValue("")
  })

  it("ignores a stale 412 conflict after the dialog closes and reopens", async () => {
    const patch = createDeferred<{ data: Event }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onError = vi.fn()
    const { client, rerender } = renderDialog({
      ...baseProps,
      onError,
      event: { ...baseEvent, version: "v1" },
    })

    fireEvent.click(save())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog
          {...baseProps}
          onError={onError}
          open={false}
          event={{ ...baseEvent, version: "v1" }}
        />
      </QueryClientProvider>
    )

    await act(async () => {
      patch.reject(editConflictError())
      await settleMicrotasks()
    })

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog
          {...baseProps}
          onError={onError}
          open
          event={{ ...baseEvent, version: "v1" }}
        />
      </QueryClientProvider>
    )

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(onError).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(save()).toBeEnabled()
  })

  it("ignores a stale save completion after closing and reopening with a new title", async () => {
    const patch = createDeferred<{ data: Event }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const { client, rerender } = renderDialog({ ...baseProps, onClose, onSuccess })

    fireEvent.click(save())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog
          {...baseProps}
          open={false}
          onClose={onClose}
          onSuccess={onSuccess}
        />
      </QueryClientProvider>
    )
    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog {...baseProps} open onClose={onClose} onSuccess={onSuccess} />
      </QueryClientProvider>
    )

    fireEvent.change(title(), { target: { value: "New reopened title" } })
    expect(title()).toHaveValue("New reopened title")

    await act(async () => {
      patch.resolve({ data: { ...baseEvent, version: "2" } })
      await settleMicrotasks()
    })

    expect(onClose).not.toHaveBeenCalled()
    expect(title()).toHaveValue("New reopened title")
  })

  it.each(["close", "unmount"] as const)(
    "aborts a pending image upload on %s and does not call patch when it resolves",
    async (action) => {
      const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:abort-upload")
      const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
      const upload = createDeferred<string>()
      mocks.uploadEventImage.mockReturnValueOnce(upload.promise)
      try {
        const user = userEvent.setup()
        const { client, rerender, unmount } = renderDialog()
        const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
        await user.upload(input, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
        await screen.findByAltText("events:alt.preview")
        await user.click(save())
        await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledOnce())

        const uploadSignal: unknown = mocks.uploadEventImage.mock.calls[0]?.[2]
        if (!(uploadSignal instanceof AbortSignal)) {
          throw new Error("Expected AbortSignal passed to uploadEventImage")
        }
        expect(uploadSignal.aborted).toBe(false)

        if (action === "close") {
          rerender(
            <QueryClientProvider client={client}>
              <EventDetailEditDialog {...baseProps} open={false} />
            </QueryClientProvider>
          )
        } else {
          unmount()
        }

        expect(uploadSignal.aborted).toBe(true)
        await act(async () => {
          upload.resolve("https://cdn.example/late.png")
          await settleMicrotasks()
        })
        expect(mocks.patch).not.toHaveBeenCalled()
      } finally {
        createObjectUrl.mockRestore()
        revokeObjectUrl.mockRestore()
      }
    }
  )

  it("submits patch only once when two form submits fire before re-render", async () => {
    const patch = createDeferred<{ data: Event }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    renderDialog()

    const form = save().closest("form")
    if (!form) throw new Error("Expected Save button inside form")
    act(() => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })

    expect(mocks.patch).toHaveBeenCalledOnce()

    await act(async () => {
      patch.resolve({ data: { ...baseEvent, version: "2" } })
      await settleMicrotasks()
    })
    expect(mocks.patch).toHaveBeenCalledOnce()
  })

  it("does not report success or update the detail cache after the session epoch advances", async () => {
    const patch = createDeferred<{ data: Event }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onClose = vi.fn()
    const onSuccess = vi.fn()
    const cachedEvent: Event = { ...baseEvent, speaker: "Original speaker", version: "1" }
    const key = ["events", "detail", cachedEvent.id, "en"]
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(key, cachedEvent)

    render(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog
          {...baseProps}
          event={cachedEvent}
          onClose={onClose}
          onSuccess={onSuccess}
        />
      </QueryClientProvider>
    )

    fireEvent.click(save())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    invalidateSessionEpoch()

    await act(async () => {
      patch.resolve({ data: { ...cachedEvent, speaker: "Updated speaker", version: "2" } })
      await settleMicrotasks()
    })

    expect(onSuccess).not.toHaveBeenCalled()
    expect(client.getQueryData<Event>(key)).toEqual(cachedEvent)
  })

  it("does not call patch when the session epoch advances during a pending upload", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:epoch-upload")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const upload = createDeferred<string>()
    mocks.uploadEventImage.mockReturnValueOnce(upload.promise)
    const onError = vi.fn()
    try {
      const user = userEvent.setup()
      renderDialog({ ...baseProps, onError })
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(input, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
      await screen.findByAltText("events:alt.preview")
      await user.click(save())
      await waitFor(() => expect(mocks.uploadEventImage).toHaveBeenCalledOnce())

      invalidateSessionEpoch()

      await act(async () => {
        upload.resolve("https://cdn.example/stale.png")
        await settleMicrotasks()
      })

      expect(mocks.patch).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(mocks.logError).not.toHaveBeenCalled()
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("ignores a failed patch after the session epoch advances", async () => {
    const patch = createDeferred<{ data: Event }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onError = vi.fn()
    renderDialog({ ...baseProps, onError })

    fireEvent.click(save())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    invalidateSessionEpoch()

    await act(async () => {
      patch.reject(editConflictError())
      await settleMicrotasks()
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(onError).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
  })

  it("resets busy state and draft when event.id changes while the dialog stays open", async () => {
    const patch = createDeferred<{ data: Event }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const { client, rerender } = renderDialog({
      ...baseProps,
      event: { ...baseEvent, id: "evt-1", title_en: "Event 1", version: "v1" },
    })

    fireEvent.click(save())
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce())

    rerender(
      <QueryClientProvider client={client}>
        <EventDetailEditDialog
          {...baseProps}
          open
          event={{ ...baseEvent, id: "evt-2", title_en: "Event 2", version: "v1" }}
        />
      </QueryClientProvider>
    )

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(title()).toHaveValue("Event 2")
    expect(save()).toBeEnabled()

    await act(async () => {
      patch.resolve({ data: { ...baseEvent, id: "evt-1", title_en: "Event 1", version: "v2" } })
      await settleMicrotasks()
    })
  })
})
