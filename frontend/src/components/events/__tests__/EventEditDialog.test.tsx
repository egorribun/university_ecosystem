import { expectImagePickerKeyboard } from "@/tests/helpers/imagePickerKeyboard"
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useRef, useState, type ComponentProps } from "react"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const { language } = vi.hoisted(() => ({ language: { current: "en" } }))
const { campusTimezone } = vi.hoisted(() => ({
  campusTimezone: { current: "America/New_York" as string | null },
}))
const { useTranslationMock, translationMock } = vi.hoisted(() => {
  const translationMock = vi.fn((key: string) => key)
  return {
    useTranslationMock: vi.fn(() => ({
      t: translationMock,
      i18n: {
        get language() {
          return language.current
        },
      },
    })),
    translationMock,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => campusTimezone.current,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ srcRaw, alt }: { srcRaw: string; alt: string }) => <img src={srcRaw} alt={alt} />,
}))

import { EventEditDialog } from "@/components/events/EventEditDialog"
import type { EventEditDraft } from "@/types/Event"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const draft: EventEditDraft = {
  id: "evt-1",
  title: "Мастер-класс",
  title_en: "Workshop",
  description: "Описание",
  description_en: "Description",
  event_type: "Семинар",
  event_type_en: "Seminar",
  location: "ГУК-305",
  location_en: "Main Building",
  starts_at: "2026-06-15T14:00",
  ends_at: "2026-06-15T16:00",
  speaker: "Dr. Ivanova",
  image_url: "https://cdn.example/event.png",
}

const createProps = (overrides: Partial<ComponentProps<typeof EventEditDialog>> = {}) => {
  const { draft: draftOverride, openedDraft: openedDraftOverride, ...rest } = overrides
  const currentDraft = draftOverride ?? draft
  return {
    open: true,
    onClose: vi.fn(),
    setDraft: vi.fn(),
    onSave: vi.fn(),
    loading: false,
    imageLoading: false,
    newImage: null,
    setNewImage: vi.fn(),
    previewUrl: null,
    ...rest,
    draft: currentDraft,
    openedDraft: openedDraftOverride ?? currentDraft,
  }
}

const StatefulEventEditDialog = (props: ComponentProps<typeof EventEditDialog>) => {
  const [currentDraft, setCurrentDraft] = useState(props.draft)
  return <EventEditDialog {...props} draft={currentDraft} setDraft={setCurrentDraft} />
}

const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })

describe("EventEditDialog", () => {
  beforeEach(() => {
    language.current = "en"
    campusTimezone.current = "America/New_York"
    vi.clearAllMocks()
    translationMock.mockImplementation((key: string) => key)
  })

  it("opens the image picker by keyboard and pointer without saving", async () => {
    const props = createProps()
    render(<EventEditDialog {...props} />)

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    await expectImagePickerKeyboard(
      screen.getByRole("button", { name: "events:form.replaceImage" }),
      input,
      screen.getByLabelText("events:form.speaker"),
      screen.getByRole("button", { name: "common:buttons.cancel" })
    )

    expect(props.onSave).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()
    expect(props.setNewImage).not.toHaveBeenCalled()
  })

  it("renders nothing when closed", () => {
    render(<EventEditDialog {...createProps({ open: false })} />)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("names and describes the dialog and marks the required fields", () => {
    render(<EventEditDialog {...createProps()} />)

    const dialog = screen.getByRole("dialog", { name: "events:dialogs.edit.title" })
    expect(dialog).toHaveAccessibleDescription("events:dialogs.edit.description")
    expect(within(dialog).getByText("events:form.requiredLegend")).toBeVisible()
    for (const label of [
      "events:form.title_en",
      "events:form.start",
      "events:form.end",
      "events:form.location_en",
    ]) {
      const field = screen.getByLabelText(label)
      expect(field).toBeRequired()
      expect(field).toHaveAttribute("aria-required", "true")
      expect(field).toHaveAccessibleName(label)
    }
    for (const label of [
      "events:form.type_en",
      "events:form.description_en",
      "events:form.speaker",
    ]) {
      expect(screen.getByLabelText(label)).not.toBeRequired()
    }
    expect(
      screen.getAllByRole("group").map((group) => group.querySelector("legend")?.textContent)
    ).toEqual(
      expect.arrayContaining([
        "events:form.sections.main",
        "events:form.sections.schedule",
        "events:form.sections.extra",
      ])
    )
  })

  it("renders English fields, preview, and saves or cancels through the dialog controls", async () => {
    const user = userEvent.setup()
    const props = createProps()
    render(<EventEditDialog {...props} />)

    expect(screen.getByLabelText("events:form.title_en")).toHaveValue("Workshop")
    expect(screen.getByLabelText("events:form.description_en")).toHaveValue("Description")
    expect(screen.getByLabelText("events:form.type_en")).toHaveValue("Seminar")
    expect(screen.getByLabelText("events:form.location_en")).toHaveValue("Main Building")
    expect(screen.getByLabelText("events:form.start")).toHaveValue("2026-06-15T14:00")
    expect(screen.getByLabelText("events:form.end")).toHaveValue("2026-06-15T16:00")
    expect(screen.getByLabelText("events:form.speaker")).toHaveValue("Dr. Ivanova")
    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", draft.image_url)
    expect(screen.getByLabelText("events:form.end")).toHaveAttribute("aria-invalid", "false")
    expect(useTranslationMock).toHaveBeenCalledWith(["events", "common"])

    fireEvent.change(screen.getByLabelText("events:form.speaker"), {
      target: { value: "Prof. Smith" },
    })
    expect(props.setDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ speaker: "Prof. Smith" })
    )

    await user.click(saveButton())
    expect(props.onSave).toHaveBeenCalledOnce()

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(props.onClose).toHaveBeenCalledOnce()
    // Cancel is not a submit button of the form.
    expect(props.onSave).toHaveBeenCalledOnce()
  })

  it("saves with Enter from a text field and closes with Escape", async () => {
    const user = userEvent.setup()
    const props = createProps()
    render(<EventEditDialog {...props} />)

    await user.click(screen.getByLabelText("events:form.speaker"))
    await user.keyboard("{Enter}")
    expect(props.onSave).toHaveBeenCalledOnce()

    await user.keyboard("{Escape}")
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  it("writes an English edit only to the _en field, leaving the Russian source title as it was", () => {
    const props = createProps()
    render(<EventEditDialog {...props} />)

    fireEvent.change(screen.getByLabelText("events:form.title_en"), {
      target: { value: "Renamed in English" },
    })

    expect(props.setDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ title_en: "Renamed in English", title: draft.title })
    )
  })

  it("uses Russian fields, updates localized values, and ignores an empty file selection", () => {
    language.current = "ru"
    const props = createProps({ previewUrl: "blob:preview" })
    render(<EventEditDialog {...props} />)

    expect(screen.getByLabelText("events:form.title")).toHaveValue("Мастер-класс")
    expect(screen.getByLabelText("events:form.description")).toHaveValue("Описание")
    expect(screen.getByLabelText("events:form.type")).toHaveValue("Семинар")
    expect(screen.getByLabelText("events:form.location")).toHaveValue("ГУК-305")
    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", "blob:preview")

    for (const [label, key, value] of [
      ["events:form.title", "title", "Новое название"],
      ["events:form.description", "description", "Новое описание"],
      ["events:form.type", "event_type", "Лекция"],
      ["events:form.location", "location", "Аудитория 101"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } })
      expect(props.setDraft).toHaveBeenLastCalledWith(expect.objectContaining({ [key]: value }))
    }

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(fileInput, { target: { files: [] } })
    expect(props.setNewImage).not.toHaveBeenCalled()
  })

  it("passes a selected file to the setter and keeps the card from seeing the click", async () => {
    const user = userEvent.setup()
    const props = createProps()
    render(<EventEditDialog {...props} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    await user.upload(fileInput, file)
    await waitFor(() => expect(props.setNewImage).toHaveBeenCalledWith(file))
    // The input is cleared, so choosing the same file again is reported again.
    expect(fileInput.value).toBe("")

    const click = createEvent.click(fileInput)
    const stopPropagation = vi.spyOn(click, "stopPropagation")
    fireEvent(fileInput, click)
    expect(stopPropagation).toHaveBeenCalledOnce()
  })

  it("locks the form while the image uploads or the event saves", () => {
    const uploading = render(<EventEditDialog {...createProps({ imageLoading: true })} />)
    expect(saveButton()).toHaveAttribute("aria-disabled", "true")
    expect(screen.getByRole("button", { name: "common:statuses.uploading" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    expect(screen.getByLabelText("events:form.title_en")).toBeDisabled()
    expect(screen.getByRole("status")).toHaveTextContent("common:statuses.saving")
    uploading.unmount()

    const props = createProps({ loading: true })
    render(<EventEditDialog {...props} />)
    expect(saveButton()).toHaveAttribute("aria-disabled", "true")
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toBeDisabled()
    fireEvent.submit(saveButton().closest("form")!)
    expect(props.onSave).not.toHaveBeenCalled()
  })

  it("falls back for missing optional draft values and an unavailable file list", () => {
    const props = createProps({
      draft: {
        ...draft,
        title: undefined,
        title_en: undefined,
        description: undefined,
        description_en: undefined,
        event_type: undefined,
        event_type_en: undefined,
        location: undefined,
        location_en: undefined,
        starts_at: undefined,
        ends_at: undefined,
        speaker: undefined,
        image_url: undefined,
      },
    })
    render(<EventEditDialog {...props} />)

    for (const label of [
      "events:form.title_en",
      "events:form.description_en",
      "events:form.type_en",
      "events:form.location_en",
      "events:form.start",
      "events:form.end",
      "events:form.speaker",
    ]) {
      expect(screen.getByLabelText(label)).toHaveValue("")
    }
    expect(screen.queryByAltText("events:alt.preview")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "events:form.uploadImage" })).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(fileInput, "files", { configurable: true, value: undefined })
    fireEvent.change(fileInput)
    expect(props.setNewImage).not.toHaveBeenCalled()
  })

  it("falls back to empty strings for missing localized fields in non-English mode", () => {
    language.current = "ru"
    const props = createProps({
      draft: {
        ...draft,
        title: undefined,
        description: undefined,
        event_type: undefined,
        location: undefined,
      },
    })
    render(<EventEditDialog {...props} />)

    expect(screen.getByLabelText("events:form.title")).toHaveValue("")
    expect(screen.getByLabelText("events:form.description")).toHaveValue("")
    expect(screen.getByLabelText("events:form.type")).toHaveValue("")
    expect(screen.getByLabelText("events:form.location")).toHaveValue("")
  })

  it("displays ISO instants at minute precision in the configured campus timezone", () => {
    const props = createProps({
      draft: {
        ...draft,
        starts_at: "2026-06-15T14:00:45.000Z",
        ends_at: "2026-06-15T16:00:45.000Z",
      },
      originalTimes: {
        startsAt: "2026-06-15T14:00:45.000Z",
        endsAt: "2026-06-15T16:00:45.000Z",
      },
    })
    render(<EventEditDialog {...props} />)

    expect(screen.getByLabelText("events:form.start")).toHaveValue("2026-06-15T10:00")
    expect(screen.getByLabelText("events:form.end")).toHaveValue("2026-06-15T12:00")
    expect(saveButton()).toBeEnabled()
  })

  it("preserves every localized edit callback and updates the preview when props change", () => {
    const props = createProps()
    const { rerender } = render(<EventEditDialog {...props} />)

    for (const [label, key, value] of [
      ["events:form.description_en", "description_en", "A precise description"],
      ["events:form.type_en", "event_type_en", "Seminar"],
      ["events:form.start", "starts_at", "2026-06-17T09:30"],
      ["events:form.end", "ends_at", "2026-06-17T11:30"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } })
      expect(props.setDraft).toHaveBeenLastCalledWith(expect.objectContaining({ [key]: value }))
    }

    expect(screen.getByLabelText("events:form.start")).toHaveValue("2026-06-15T14:00")
    expect(screen.getByLabelText("events:form.end")).toHaveValue("2026-06-15T16:00")

    rerender(
      <EventEditDialog
        {...props}
        draft={{ ...draft, image_url: "https://cdn.example/updated.png" }}
        previewUrl={null}
      />
    )
    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute(
      "src",
      "https://cdn.example/updated.png"
    )

    rerender(
      <EventEditDialog
        {...props}
        draft={{ ...draft, image_url: "https://cdn.example/updated.png" }}
        previewUrl="blob:latest"
      />
    )
    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", "blob:latest")
  })

  it.each([
    ["en", "events:form.title_en", "events:form.location_en"],
    ["ru", "events:form.title", "events:form.location"],
  ] as const)(
    "requires a title and location in %s, reporting them once the field is left",
    async (locale, titleLabel, locationLabel) => {
      language.current = locale
      const user = userEvent.setup()
      render(
        <StatefulEventEditDialog
          {...createProps({
            draft: { ...draft, title: "", title_en: "", location: " ", location_en: "" },
          })}
        />
      )

      expect(saveButton()).toBeDisabled()
      expect(screen.queryByText("events:form.errors.titleRequired")).not.toBeInTheDocument()

      await user.click(screen.getByLabelText(titleLabel))
      await user.click(screen.getByLabelText(locationLabel))
      await user.tab()

      expect(screen.getByLabelText(titleLabel)).toHaveAttribute("aria-invalid", "true")
      expect(screen.getByLabelText(titleLabel)).toHaveAccessibleDescription(
        "events:form.errors.titleRequired"
      )
      expect(screen.getByLabelText(locationLabel)).toHaveAccessibleDescription(
        "events:form.errors.locationRequired"
      )

      await user.type(screen.getByLabelText(titleLabel), "Named")
      await user.type(screen.getByLabelText(locationLabel), "Hall")
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(saveButton()).toBeEnabled()
    }
  )

  it("accepts the other language's title as the fallback for a cleared localized title", () => {
    render(<EventEditDialog {...createProps({ draft: { ...draft, title_en: "" } })} />)
    expect(saveButton()).toBeEnabled()
  })

  it.each([
    ["en", "events:form.title_en", "Workshop", "End time must be after the start time"],
    ["ru", "events:form.title", "Мастер-класс", "Время окончания должно быть позже начала"],
  ] as const)(
    "blocks a backwards event in %s and recovers when the end is corrected",
    async (locale, titleLabel, titleValue, expectedMessage) => {
      language.current = locale
      translationMock.mockImplementation((key: string) =>
        key === "events:form.errors.endsBeforeStarts" ? expectedMessage : key
      )

      const props = createProps({
        draft: {
          ...draft,
          starts_at: "2026-06-15T16:00",
          ends_at: "2026-06-15T14:00",
        },
      })
      const user = userEvent.setup()
      render(<StatefulEventEditDialog {...props} />)

      expect(screen.getByLabelText(titleLabel)).toHaveValue(titleValue)
      const endInput = screen.getByLabelText("events:form.end")
      expect(endInput).toHaveAttribute("aria-invalid", "true")
      expect(screen.getByRole("alert")).toHaveTextContent(expectedMessage)
      expect(endInput).toHaveAccessibleDescription(expectedMessage)
      expect(saveButton()).toBeDisabled()

      fireEvent.change(endInput, { target: { value: "2026-06-15T18:00" } })

      expect(endInput).toHaveValue("2026-06-15T18:00")
      expect(endInput).toHaveAttribute("aria-invalid", "false")
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(saveButton()).toBeEnabled()

      await user.click(saveButton())
      expect(props.onSave).toHaveBeenCalledOnce()
    }
  )

  it("reports a missing campus timezone on both dates", () => {
    campusTimezone.current = null
    render(<EventEditDialog {...createProps()} />)

    expect(screen.getByLabelText("events:form.start")).toHaveAccessibleDescription(
      "events:form.errors.campusTimezoneUnavailable"
    )
    expect(screen.getByLabelText("events:form.end")).toHaveAccessibleDescription(
      "events:form.errors.campusTimezoneUnavailable"
    )
    expect(saveButton()).toBeDisabled()
  })

  it("disables save anyway when invalid and describes fields in regional English and Russian", () => {
    const conflict = {
      state: {
        status: "shown" as const,
        latest: { ...draft, title: "Новое", title_en: "Their title", version: "v2" },
      },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway: vi.fn(),
    }
    language.current = "en-US"
    const view = render(
      <EventEditDialog
        {...createProps({
          draft: { ...draft, title: "", title_en: "" },
          conflict,
        })}
      />
    )
    const notice = screen.getByRole("region", { name: "editConflict.title" })
    expect(within(notice).getByText("events:form.title_en")).toBeInTheDocument()
    expect(within(notice).getByText("Their title")).toBeInTheDocument()
    expect(within(notice).getByRole("button", { name: "editConflict.saveAnyway" })).toBeDisabled()

    language.current = "ru"
    view.rerender(
      <EventEditDialog
        {...createProps({
          openedDraft: { ...draft, speaker: undefined },
          conflict: {
            ...conflict,
            state: {
              status: "shown",
              latest: {
                title: "Новое",
                event_type: "Лекция",
                description: "Новое описание",
                location: "Кабинет 2",
                speaker: undefined,
                starts_at: "2026-06-15T14:00",
                ends_at: "2026-06-15T16:00",
                version: "v2",
              },
            },
          },
        })}
      />
    )
    const ruNotice = screen.getByRole("region", { name: "editConflict.title" })
    expect(within(ruNotice).getByText("events:form.title")).toBeInTheDocument()
    expect(within(ruNotice).getByText("events:form.type")).toBeInTheDocument()
    expect(within(ruNotice).getByText("events:form.description")).toBeInTheDocument()
    expect(within(ruNotice).getByText("events:form.location")).toBeInTheDocument()
  })

  it("awaits a pending header check before saving, refuses invalid files, and ignores closes", async () => {
    const makeDeferredFile = (name: string) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pending = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const file = new File([PNG_BYTES], name, { type: "image/png" })
      vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
      return { file, resolveBuffer }
    }

    const onSave = vi.fn()
    const StatefulWrapper = ({ open }: { open: boolean }) => {
      const [currentDraft, setCurrentDraft] = useState(draft)
      const [newImage, setNewImage] = useState<File | null>(null)
      return (
        <EventEditDialog
          {...createProps({ open, onSave })}
          draft={currentDraft}
          openedDraft={draft}
          setDraft={setCurrentDraft}
          newImage={newImage}
          setNewImage={setNewImage}
        />
      )
    }

    const view = render(<StatefulWrapper open />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const form = saveButton().closest("form")!

    const valid = makeDeferredFile("valid.png")
    fireEvent.change(input, { target: { files: [valid.file] } })
    fireEvent.submit(form)
    fireEvent.submit(form)
    expect(onSave).not.toHaveBeenCalled()

    await act(async () => {
      valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave).toHaveBeenCalledWith(expect.any(AbortSignal))

    onSave.mockClear()
    const refused = makeDeferredFile("fake.png")
    fireEvent.change(input, { target: { files: [refused.file] } })
    fireEvent.submit(form)
    await act(async () => {
      refused.resolveBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x18]).buffer)
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("news:form.validation.imageFormats")
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.submit(form)
    expect(onSave).toHaveBeenCalledTimes(1)

    onSave.mockClear()
    const closed = makeDeferredFile("closed.png")
    fireEvent.change(input, { target: { files: [closed.file] } })
    fireEvent.submit(form)
    view.rerender(<StatefulWrapper open={false} />)
    await act(async () => {
      closed.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    expect(onSave).not.toHaveBeenCalled()
  })

  it.each([
    ["events:form.location_en", { ...draft, location: "", location_en: "Main Building" }],
    ["events:form.title_en", { ...draft, title: "", title_en: "Workshop" }],
  ] as const)(
    "disables editing during a pending image check and skips saving if %s is cleared",
    async (fieldLabel, initialDraft) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pending = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const file = new File([PNG_BYTES], "pending.png", { type: "image/png" })
      vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)

      const onSave = vi.fn()
      const StatefulWrapper = () => {
        const [currentDraft, setCurrentDraft] = useState<EventEditDraft>(initialDraft)
        const [newImage, setNewImage] = useState<File | null>(null)
        return (
          <EventEditDialog
            {...createProps({ onSave })}
            draft={currentDraft}
            openedDraft={initialDraft}
            setDraft={setCurrentDraft}
            newImage={newImage}
            setNewImage={setNewImage}
          />
        )
      }

      render(<StatefulWrapper />)
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      const form = saveButton().closest("form")!
      const field = screen.getByLabelText(fieldLabel)
      const cancelButton = screen.getByRole("button", { name: "common:buttons.cancel" })

      fireEvent.change(input, { target: { files: [file] } })
      fireEvent.submit(form)

      expect(field).toBeDisabled()
      expect(cancelButton).toBeDisabled()

      fireEvent.change(field, { target: { value: "" } })
      await act(async () => {
        resolveBuffer(PNG_BYTES.buffer.slice(0))
        await pending
      })

      await waitFor(() => expect(field).toBeEnabled())
      expect(cancelButton).toBeEnabled()
      expect(onSave).not.toHaveBeenCalled()
    }
  )

  it("does not save when a pending image check finishes while discard confirmation is open", async () => {
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pending = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const file = new File([PNG_BYTES], "discard-pending.png", { type: "image/png" })
    vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)

    const onSave = vi.fn()
    const StatefulWrapper = () => {
      const [currentDraft, setCurrentDraft] = useState(draft)
      const [newImage, setNewImage] = useState<File | null>(null)
      return (
        <EventEditDialog
          {...createProps({ onSave })}
          draft={currentDraft}
          openedDraft={draft}
          setDraft={setCurrentDraft}
          newImage={newImage}
          setNewImage={setNewImage}
        />
      )
    }

    render(<StatefulWrapper />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const form = saveButton().closest("form")!

    fireEvent.change(screen.getByLabelText("events:form.speaker"), {
      target: { value: "Dr. Pending" },
    })
    fireEvent.change(input, { target: { files: [file] } })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    fireEvent.submit(form)
    await act(async () => {
      resolveBuffer(PNG_BYTES.buffer.slice(0))
      await pending
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
    })

    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("releases the pending image check latch when the parent clears newImage during the check", async () => {
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pending = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const file = new File([PNG_BYTES], "cleared-during-check.png", { type: "image/png" })
    vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)

    const onSave = vi.fn()
    const StatefulWrapper = () => {
      const [currentDraft, setCurrentDraft] = useState(draft)
      const [newImage, setNewImage] = useState<File | null>(null)
      const clearedDuringCheckRef = useRef(false)
      const handleSelectImage = (nextImage: File | null) => {
        if (!clearedDuringCheckRef.current) {
          setNewImage(nextImage)
        }
      }
      return (
        <>
          <button
            type="button"
            onClick={() => {
              clearedDuringCheckRef.current = true
              setNewImage(null)
            }}
          >
            Clear image externally
          </button>
          <EventEditDialog
            {...createProps({ onSave })}
            draft={currentDraft}
            openedDraft={draft}
            setDraft={setCurrentDraft}
            newImage={newImage}
            setNewImage={handleSelectImage}
          />
        </>
      )
    }

    render(<StatefulWrapper />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const form = saveButton().closest("form")!
    const speakerField = screen.getByLabelText("events:form.speaker")
    const cancelButton = screen.getByRole("button", { name: "common:buttons.cancel" })

    fireEvent.change(input, { target: { files: [file] } })
    fireEvent.submit(form)

    expect(speakerField).toBeDisabled()
    expect(cancelButton).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: "Clear image externally", hidden: true }))
    await act(async () => {
      resolveBuffer(PNG_BYTES.buffer.slice(0))
      await pending
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    await waitFor(() => expect(cancelButton).toBeEnabled())
    expect(speakerField).toBeEnabled()
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.submit(form)
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it("clears the pending check latch when a replacement image finishes before the first check", async () => {
    const makeDeferredFile = (name: string) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pending = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const file = new File([PNG_BYTES], name, { type: "image/png" })
      vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
      return { file, pending, resolveBuffer }
    }

    const onSave = vi.fn()
    const StatefulWrapper = () => {
      const [currentDraft, setCurrentDraft] = useState(draft)
      const [newImage, setNewImage] = useState<File | null>(null)
      return (
        <EventEditDialog
          {...createProps({ onSave })}
          draft={currentDraft}
          openedDraft={draft}
          setDraft={setCurrentDraft}
          newImage={newImage}
          setNewImage={setNewImage}
          previewUrl={newImage ? `blob:${newImage.name}` : null}
        />
      )
    }

    render(<StatefulWrapper />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const form = saveButton().closest("form")!
    const speakerField = screen.getByLabelText("events:form.speaker")
    const cancelButton = screen.getByRole("button", { name: "common:buttons.cancel" })

    const first = makeDeferredFile("first.png")
    const second = makeDeferredFile("second.png")
    fireEvent.change(input, { target: { files: [first.file] } })
    fireEvent.submit(form)

    expect(speakerField).toBeDisabled()
    expect(cancelButton).toBeDisabled()
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { files: [second.file] } })
    await act(async () => {
      second.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await second.pending
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    await waitFor(() => expect(cancelButton).toBeEnabled())
    expect(speakerField).toBeEnabled()
    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", "blob:second.png")
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.submit(form)
    expect(onSave).toHaveBeenCalledTimes(1)

    await act(async () => {
      first.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await first.pending
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(cancelButton).toBeEnabled()
    expect(speakerField).toBeEnabled()
    expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", "blob:second.png")
  })
})
