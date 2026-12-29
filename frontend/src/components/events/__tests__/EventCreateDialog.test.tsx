import { expectImagePickerKeyboard } from "@/tests/helpers/imagePickerKeyboard"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
const { useTranslationMock } = vi.hoisted(() => ({
  useTranslationMock: vi.fn(() => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  })),
}))
const { campusTimezone } = vi.hoisted(() => ({
  campusTimezone: { current: "America/New_York" as string | null },
}))
vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => campusTimezone.current,
}))
// Regression guard: EventCreateDialog must never invoke uploadEventImage eagerly
// on file selection (where event_id would default to 0 before the event exists).
const { uploadEventImage } = vi.hoisted(() => ({
  uploadEventImage: vi.fn<(file: File) => Promise<string>>(() =>
    Promise.resolve("https://cdn.example.com/uploaded.png")
  ),
}))
vi.mock("@/api/events", () => ({ uploadEventImage }))

import {
  EventCreateDialog,
  EventImageAttachError,
  createUploadGenerationCleanup,
  invalidateUploadGeneration,
} from "@/components/events/EventCreateDialog"
import { firstSelectedFile } from "@/components/events/EventFormFields"
import { normalizeLocalizedValue } from "@/components/events/eventFormValidation"
import * as eventDateTime from "@/utils/eventDateTime"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const baseProps = {
  open: true,
  onClose: vi.fn(),
  onCreated: vi.fn(),
  language: "ru" as const,
}

/** Every field is labelled by its own <label>; required marks stay outside it. */
function fieldByLabel(labelText: string): HTMLElement {
  return screen.getByLabelText(labelText)
}

/** The dialog's <form>, to submit it the way a script or assistive tool could. */
function formOf(control: HTMLElement): HTMLFormElement {
  const form = control.closest("form")
  if (!form) throw new Error("Expected the control inside the event form")
  return form
}

describe("EventCreateDialog", () => {
  beforeEach(() => {
    campusTimezone.current = "America/New_York"
    uploadEventImage.mockReset()
    uploadEventImage.mockResolvedValue("https://cdn.example.com/uploaded.png")
  })

  it("opens the image picker by keyboard and pointer without creating", async () => {
    const onCreated = vi.fn()
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)

    fireEvent.change(fieldByLabel("events:form.title"), {
      target: { value: "Keyboard image" },
    })
    fireEvent.change(fieldByLabel("events:form.location"), {
      target: { value: "Campus hall" },
    })
    fireEvent.change(fieldByLabel("events:form.start"), {
      target: { value: "2030-01-15T10:00" },
    })
    fireEvent.change(fieldByLabel("events:form.end"), {
      target: { value: "2030-01-15T11:00" },
    })
    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeEnabled()

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    await expectImagePickerKeyboard(
      screen.getByRole("button", { name: "events:form.uploadImage" }),
      input,
      fieldByLabel("events:form.speaker"),
      fieldByLabel("events:form.start")
    )

    expect(uploadEventImage).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("normalizes localized required values and rejects whitespace-only fallbacks", () => {
    expect(normalizeLocalizedValue("  Primary title  ", "Fallback title")).toBe("Primary title")
    expect(normalizeLocalizedValue("   ", "  Fallback title  ")).toBe("Fallback title")
    expect(normalizeLocalizedValue(" ", "\t")).toBe("")
    expect(normalizeLocalizedValue(null, undefined)).toBe("")
  })

  it("returns only the first selected file and invalidates upload generations monotonically", () => {
    const file = new File([PNG_BYTES], "cover.png", { type: "image/png" })
    expect(firstSelectedFile(null)).toBeUndefined()
    expect(firstSelectedFile(undefined)).toBeUndefined()
    expect(firstSelectedFile([] as unknown as FileList)).toBeUndefined()
    expect(firstSelectedFile([file] as unknown as FileList)).toBe(file)

    const generation = { current: 4 }
    invalidateUploadGeneration(generation)
    expect(generation.current).toBe(5)
  })

  it("keeps upload cancellation lifecycle contracts explicit", () => {
    const generation = { current: 4 }
    const onCleanup = vi.fn()
    const cleanup = createUploadGenerationCleanup(generation, onCleanup)

    cleanup()

    expect(generation.current).toBe(5)
    expect(onCleanup).toHaveBeenCalledOnce()

    const noCallbackGeneration = { current: 7 }
    expect(() => createUploadGenerationCleanup(noCallbackGeneration)()).not.toThrow()
    expect(noCallbackGeneration.current).toBe(8)
  })

  it("renders nothing when open=false", () => {
    render(<EventCreateDialog {...baseProps} open={false} />)
    expect(screen.queryByText("events:dialogs.create.title")).not.toBeInTheDocument()
  })

  it("lays the image upload out like the fields around it, with an image icon inline", () => {
    render(<EventCreateDialog {...baseProps} />)
    const imageLabel = screen.getByText("events:form.image")
    const speakerLabel = screen.getByText("events:form.speaker")
    expect(imageLabel.className).toBe(speakerLabel.className)
    expect(screen.getByRole("group", { name: "events:form.image" })).toContainElement(
      screen.getByRole("button", { name: "events:form.uploadImage" })
    )

    const upload = screen.getByRole("button", { name: "events:form.uploadImage" })
    const icon = upload.querySelector("svg")
    expect(icon).toHaveClass("lucide-image-plus")
    // The icon sits beside the text (Button's leading slot), not inside the
    // text span where the block-level SVG would push the text onto a new line.
    expect(screen.getByText("events:form.uploadImage")).not.toContainElement(icon)
  })

  it("stacks the start and end date-time fields so neither value is clipped", () => {
    render(<EventCreateDialog {...baseProps} />)
    const dates = fieldByLabel("events:form.start").closest(".grid")
    expect(dates).toContainElement(fieldByLabel("events:form.end"))
    expect(dates).toHaveClass("grid-cols-1")
    const columnClasses = dates?.className.split(" ").filter((name) => name.includes("grid-cols-"))
    expect(columnClasses).toEqual(["grid-cols-1"])
  })

  it("renders the create dialog with localized RU labels and a disabled submit", () => {
    render(<EventCreateDialog {...baseProps} />)
    expect(screen.getByText("events:dialogs.create.title")).toBeInTheDocument()
    expect(screen.getByText("events:form.title")).toBeInTheDocument()
    expect(screen.getByText("events:form.location")).toBeInTheDocument()
    expect(screen.getByText("events:form.start")).toBeInTheDocument()
    expect(screen.getByText("events:form.end")).toBeInTheDocument()
    expect(screen.getByText("events:form.description")).toBeInTheDocument()
    expect(screen.getByText("events:form.type")).toBeInTheDocument()
    expect(screen.getByText("events:form.speaker")).toBeInTheDocument()
    expect(screen.getByText("events:form.image")).toBeInTheDocument()
    expect(screen.getByText("events:form.uploadImage")).toBeInTheDocument()
    expect(useTranslationMock).toHaveBeenCalledWith(["events", "common"])
    expect(fieldByLabel("events:form.title")).toHaveValue("")
    expect(fieldByLabel("events:form.description")).toHaveValue("")
    expect(fieldByLabel("events:form.type")).toHaveValue("")
    expect(fieldByLabel("events:form.location")).toHaveValue("")
    expect(fieldByLabel("events:form.speaker")).toHaveValue("")
    expect(fieldByLabel("events:form.start")).toHaveValue("")
    expect(fieldByLabel("events:form.end")).toHaveValue("")
    expect(screen.queryByText("events:form.errors.endsBeforeStarts")).not.toBeInTheDocument()
    // Submit disabled until required fields are filled
    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeDisabled()
  })

  it("marks the required fields accessibly and explains the mark", () => {
    render(<EventCreateDialog {...baseProps} />)

    expect(screen.getByText("events:form.requiredLegend")).toBeVisible()
    for (const label of [
      "events:form.title",
      "events:form.start",
      "events:form.end",
      "events:form.location",
    ]) {
      const field = fieldByLabel(label)
      expect(field).toBeRequired()
      expect(field).toHaveAttribute("aria-required", "true")
      // The visual asterisk is hidden from assistive technology and the name.
      expect(field).toHaveAccessibleName(label)
      const mark = screen.getByText(label).nextElementSibling
      expect(mark).toHaveTextContent("*")
      expect(mark).toHaveAttribute("aria-hidden", "true")
    }
    for (const label of ["events:form.description", "events:form.type", "events:form.speaker"]) {
      expect(fieldByLabel(label)).not.toBeRequired()
      expect(fieldByLabel(label)).not.toHaveAttribute("aria-required")
    }
  })

  it("groups the fields into the shared sections in one order", () => {
    render(<EventCreateDialog {...baseProps} />)

    const section = (name: string) => screen.getByRole("group", { name })
    const fieldsIn = (name: string) =>
      Array.from(section(name).querySelectorAll("label, [id] > span")).map(
        (node) => node.textContent
      )
    expect(fieldsIn("events:form.sections.main")).toEqual([
      "events:form.title",
      "events:form.type",
      "events:form.description",
    ])
    expect(fieldsIn("events:form.sections.schedule")).toEqual([
      "events:form.start",
      "events:form.end",
      "events:form.location",
    ])
    expect(section("events:form.sections.extra")).toContainElement(
      fieldByLabel("events:form.speaker")
    )
    expect(section("events:form.sections.extra")).toContainElement(
      screen.getByRole("button", { name: "events:form.uploadImage" })
    )
  })

  it("reports a missing required value once the field is left, then clears it", async () => {
    const user = userEvent.setup()
    render(<EventCreateDialog {...baseProps} />)

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await user.click(fieldByLabel("events:form.title"))
    await user.click(fieldByLabel("events:form.location"))
    await user.click(fieldByLabel("events:form.start"))
    await user.click(fieldByLabel("events:form.end"))
    await user.click(fieldByLabel("events:form.speaker"))

    for (const [label, message] of [
      ["events:form.title", "events:form.errors.titleRequired"],
      ["events:form.location", "events:form.errors.locationRequired"],
      ["events:form.start", "events:form.errors.startRequired"],
      ["events:form.end", "events:form.errors.endRequired"],
    ] as const) {
      expect(fieldByLabel(label)).toHaveAttribute("aria-invalid", "true")
      expect(fieldByLabel(label)).toHaveAccessibleDescription(message)
    }
    expect(screen.getAllByRole("alert")).toHaveLength(4)

    await user.type(fieldByLabel("events:form.title"), "Named")
    await user.type(fieldByLabel("events:form.location"), "   ")
    expect(fieldByLabel("events:form.title")).toHaveAttribute("aria-invalid", "false")
    // Whitespace alone is still missing.
    expect(fieldByLabel("events:form.location")).toHaveAccessibleDescription(
      "events:form.errors.locationRequired"
    )
  })

  it("creates with Enter from a text field once the form is valid", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} />)

    await user.type(fieldByLabel("events:form.title"), "Keyboard event{Enter}")
    expect(onCreated).not.toHaveBeenCalled()

    fireEvent.change(fieldByLabel("events:form.location"), { target: { value: "Hall C" } })
    fireEvent.change(fieldByLabel("events:form.start"), { target: { value: "2026-01-15T10:00" } })
    fireEvent.change(fieldByLabel("events:form.end"), { target: { value: "2026-01-15T11:00" } })
    await user.type(fieldByLabel("events:form.speaker"), "{Enter}")

    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce())
  })

  it("ignores a programmatic submit of an incomplete form", () => {
    const onCreated = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} />)

    fireEvent.change(fieldByLabel("events:form.title"), { target: { value: "Half done" } })
    fireEvent.submit(formOf(screen.getByRole("button", { name: "common:buttons.create" })))

    expect(onCreated).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("creates once when the form is submitted again during a pending create", async () => {
    let finishCreate!: () => void
    const onCreated = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCreate = resolve
        })
    )
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)
    fireEvent.change(fieldByLabel("events:form.title"), { target: { value: "Busy event" } })
    fireEvent.change(fieldByLabel("events:form.location"), { target: { value: "Hall D" } })
    fireEvent.change(fieldByLabel("events:form.start"), { target: { value: "2026-01-15T10:00" } })
    fireEvent.change(fieldByLabel("events:form.end"), { target: { value: "2026-01-15T11:00" } })
    const submit = screen.getByRole("button", { name: "common:buttons.create" })

    fireEvent.click(submit)
    await waitFor(() => expect(submit).toHaveAttribute("aria-busy", "true"))
    fireEvent.submit(formOf(submit))
    expect(onCreated).toHaveBeenCalledOnce()

    await act(async () => finishCreate())
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onCreated).toHaveBeenCalledOnce()
  })

  it("uses the _en label keys when language is en", () => {
    render(<EventCreateDialog {...baseProps} language="en" />)
    expect(screen.getByText("events:form.title_en")).toBeInTheDocument()
    expect(screen.getByText("events:form.location_en")).toBeInTheDocument()
    expect(screen.getByText("events:form.description_en")).toBeInTheDocument()
    expect(screen.getByText("events:form.type_en")).toBeInTheDocument()
  })

  it("updates optional description, type, and speaker fields", async () => {
    const user = userEvent.setup()
    render(<EventCreateDialog {...baseProps} language="en" />)

    await user.type(fieldByLabel("events:form.description_en"), "Talk details")
    await user.type(fieldByLabel("events:form.type_en"), "Workshop")
    await user.type(fieldByLabel("events:form.speaker"), "Dr. Ada Lovelace")

    expect(fieldByLabel("events:form.description_en")).toHaveValue("Talk details")
    expect(fieldByLabel("events:form.type_en")).toHaveValue("Workshop")
    expect(fieldByLabel("events:form.speaker")).toHaveValue("Dr. Ada Lovelace")
  })

  it("enables submit once title/location/dates are valid and fires onCreated", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)

    await user.type(fieldByLabel("events:form.title"), "Tech Talk")
    await user.type(fieldByLabel("events:form.location"), "Hall A")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T12:00")

    const submit = screen.getByRole("button", { name: "common:buttons.create" })
    expect(submit).toBeEnabled()

    await user.click(submit)
    expect(onCreated).toHaveBeenCalledOnce()
    const draft = onCreated.mock.calls[0]?.[0] as Record<string, string>
    expect(draft.title).toBe("Tech Talk")
    expect(draft.location).toBe("Hall A")
    expect(draft.starts_at).toBe("2026-01-15T15:00:00.000Z")
    expect(draft.ends_at).toBe("2026-01-15T17:00:00.000Z")
    // handleSubmit also closes the dialog
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each([
    ["title", "events:form.title"],
    ["location", "events:form.location"],
    ["start", "events:form.start"],
    ["end", "events:form.end"],
  ] as const)("keeps create disabled when the required %s is missing", (_field, missingLabel) => {
    render(<EventCreateDialog {...baseProps} />)
    const values: Record<string, string> = {
      "events:form.title": "Required title",
      "events:form.location": "Required room",
      "events:form.start": "2026-01-15T10:00",
      "events:form.end": "2026-01-15T11:00",
    }
    for (const [label, value] of Object.entries(values)) {
      if (label !== missingLabel) fireEvent.change(fieldByLabel(label), { target: { value } })
    }

    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeDisabled()
  })

  it("shows the end-before-start validation error and keeps submit disabled", async () => {
    const user = userEvent.setup()
    render(<EventCreateDialog {...baseProps} />)

    await user.type(fieldByLabel("events:form.title"), "Reversed")
    await user.type(fieldByLabel("events:form.location"), "Hall B")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T12:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T10:00")

    expect(screen.getByText("events:form.errors.endsBeforeStarts")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeDisabled()
  })

  it.each([
    ["en", "2026-03-08T02:30", "events:form.errors.nonexistentCampusTime"],
    ["ru", "2026-11-01T01:30", "events:form.errors.ambiguousCampusTime"],
  ] as const)("blocks campus DST wall time errors in %s", (language, start, errorKey) => {
    campusTimezone.current = "America/New_York"
    const onCreated = vi.fn()
    render(<EventCreateDialog {...baseProps} language={language} onCreated={onCreated} />)

    fireEvent.change(
      fieldByLabel(language === "en" ? "events:form.title_en" : "events:form.title"),
      {
        target: { value: "DST event" },
      }
    )
    fireEvent.change(
      fieldByLabel(language === "en" ? "events:form.location_en" : "events:form.location"),
      { target: { value: "Campus hall" } }
    )
    fireEvent.change(fieldByLabel("events:form.start"), { target: { value: start } })
    fireEvent.change(fieldByLabel("events:form.end"), {
      target: { value: "2026-11-01T03:00" },
    })

    expect(screen.getByText(errorKey)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeDisabled()
    expect(onCreated).not.toHaveBeenCalled()
  })

  it("shows a readable error and blocks submission without the server campus timezone", () => {
    campusTimezone.current = null
    render(<EventCreateDialog {...baseProps} />)
    expect(screen.getAllByText("events:form.errors.campusTimezoneUnavailable")).toHaveLength(2)
    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeDisabled()
  })

  it("invokes onClose via the Cancel button", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onClose={onClose} />)
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("previews a selected image locally without calling uploadEventImage and forwards the File on submit", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    const createObjectURL = vi
      .fn<(object: unknown) => string>()
      .mockReturnValueOnce("blob:first-preview")
      .mockReturnValueOnce("blob:second-preview")
    const revokeObjectURL = vi.fn()
    urlCtor.createObjectURL = createObjectURL
    urlCtor.revokeObjectURL = revokeObjectURL

    try {
      const user = userEvent.setup()
      const onCreated = vi.fn()
      const onClose = vi.fn()
      render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)

      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      const file = new File([PNG_BYTES], "banner.png", { type: "image/png" })
      await user.upload(fileInput, file)

      expect(uploadEventImage).not.toHaveBeenCalled()
      expect(await screen.findByText("events:form.replaceImage")).toBeInTheDocument()
      expect(screen.getByAltText("events:alt.preview")).toHaveAttribute("src", "blob:first-preview")

      const replacement = new File([PNG_BYTES], "replacement.png", { type: "image/png" })
      await user.upload(fileInput, replacement)

      expect(uploadEventImage).not.toHaveBeenCalled()
      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:first-preview"))
      expect(screen.getByAltText("events:alt.preview")).toHaveAttribute(
        "src",
        "blob:second-preview"
      )

      await user.type(fieldByLabel("events:form.title"), "With Image")
      await user.type(fieldByLabel("events:form.location"), "Hall C")
      await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
      await user.type(fieldByLabel("events:form.end"), "2026-01-15T12:00")
      const submit = screen.getByRole("button", { name: "common:buttons.create" })
      expect(submit).toBeEnabled()
      await user.click(submit)

      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "With Image",
          location: "Hall C",
        }),
        {
          imageFile: replacement,
          createdEventId: null,
          signal: expect.any(AbortSignal),
          onUploadPhaseChange: expect.any(Function),
        }
      )
      const submittedDraft = onCreated.mock.calls[0]?.[0] as Record<string, unknown>
      expect(submittedDraft).not.toHaveProperty("image_url")
      expect(onClose).toHaveBeenCalledOnce()
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:second-preview")
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })

  it("allows clearing a selected image and submitting without an image", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi.fn(() => "blob:clear-me")
    const revokeObjectURL = vi.fn()
    urlCtor.revokeObjectURL = revokeObjectURL

    try {
      const user = userEvent.setup()
      const onCreated = vi.fn()
      render(<EventCreateDialog {...baseProps} onCreated={onCreated} />)

      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
      expect(await screen.findByAltText("events:alt.preview")).toHaveAttribute(
        "src",
        "blob:clear-me"
      )

      await user.click(screen.getByRole("button", { name: "common:buttons.clear" }))
      expect(screen.queryByAltText("events:alt.preview")).not.toBeInTheDocument()
      expect(screen.getByText("events:form.uploadImage")).toBeInTheDocument()
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:clear-me")

      await user.type(fieldByLabel("events:form.title"), "No cover")
      await user.type(fieldByLabel("events:form.location"), "Hall D")
      await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
      await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")
      await user.click(screen.getByRole("button", { name: "common:buttons.create" }))

      expect(onCreated).toHaveBeenCalledOnce()
      expect(onCreated.mock.calls[0]).toHaveLength(1)
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })

  it("reports post-create image attachment failure without locking submit or double-creating", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi
      .fn<(obj: unknown) => string>()
      .mockReturnValueOnce("blob:attach-fail")
      .mockReturnValueOnce("blob:attach-retry")
    urlCtor.revokeObjectURL = vi.fn()

    try {
      const user = userEvent.setup()
      const onClose = vi.fn()
      const onCreated = vi
        .fn()
        .mockRejectedValueOnce(new EventImageAttachError("event-uuid-7", new Error("upload boom")))
        .mockResolvedValueOnce(undefined)

      render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      const firstFile = new File([PNG_BYTES], "first.png", { type: "image/png" })
      await user.type(fieldByLabel("events:form.title"), "Event with cover")
      await user.type(fieldByLabel("events:form.location"), "Main hall")
      await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
      await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")
      await user.upload(fileInput, firstFile)
      await screen.findByAltText("events:alt.preview")

      const submit = screen.getByRole("button", { name: "common:buttons.create" })
      await user.click(submit)

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "events:detail.upload.errors.failed"
      )
      expect(submit).toBeEnabled()
      expect(submit).toHaveFocus()
      expect(fieldByLabel("events:form.title")).toBeDisabled()
      expect(onClose).not.toHaveBeenCalled()

      const secondFile = new File([PNG_BYTES], "second.png", { type: "image/png" })
      await user.upload(fileInput, secondFile)
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())

      await user.click(submit)
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(onCreated).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ title: "Event with cover" }),
        {
          imageFile: secondFile,
          createdEventId: "event-uuid-7",
          signal: expect.any(AbortSignal),
          onUploadPhaseChange: expect.any(Function),
        }
      )
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })

  it("allows clearing the image after attachment failure and finishing with the existing event id", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi.fn(() => "blob:drop-after-fail")
    urlCtor.revokeObjectURL = vi.fn()

    try {
      const user = userEvent.setup()
      const onClose = vi.fn()
      const onCreated = vi
        .fn()
        .mockRejectedValueOnce(new EventImageAttachError("event-uuid-9"))
        .mockResolvedValueOnce(undefined)

      render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)
      await user.type(fieldByLabel("events:form.title"), "Drop failed cover")
      await user.type(fieldByLabel("events:form.location"), "Hall Z")
      await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
      await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")
      await user.upload(
        document.querySelector<HTMLInputElement>('input[type="file"]')!,
        new File([PNG_BYTES], "bad.png", { type: "image/png" })
      )
      await screen.findByAltText("events:alt.preview")

      const submit = screen.getByRole("button", { name: "common:buttons.create" })
      await user.click(submit)
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "events:detail.upload.errors.failed"
      )

      await user.click(screen.getByRole("button", { name: "common:buttons.clear" }))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      await user.click(submit)

      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(onCreated).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ title: "Drop failed cover" }),
        { imageFile: null, createdEventId: "event-uuid-9" }
      )
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })

  it("ignores stale submit completion or failure after the parent closes the dialog", async () => {
    let resolveCreate!: () => void
    let rejectCreate!: (reason: unknown) => void
    const onCreated = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveCreate = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectCreate = reject
          })
      )
    const onClose = vi.fn()
    const user = userEvent.setup()

    const { rerender } = render(
      <EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />
    )
    await user.type(fieldByLabel("events:form.title"), "Parent closes mid-submit")
    await user.type(fieldByLabel("events:form.location"), "Hall P")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")
    await user.click(screen.getByRole("button", { name: "common:buttons.create" }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))

    rerender(
      <EventCreateDialog {...baseProps} open={false} onCreated={onCreated} onClose={onClose} />
    )
    await act(async () => {
      resolveCreate()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()

    rerender(<EventCreateDialog {...baseProps} open onCreated={onCreated} onClose={onClose} />)
    await user.click(screen.getByRole("button", { name: "common:buttons.create" }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(2))

    rerender(
      <EventCreateDialog {...baseProps} open={false} onCreated={onCreated} onClose={onClose} />
    )
    await act(async () => {
      rejectCreate(new Error("late failure"))
      await Promise.resolve()
    })
    rerender(<EventCreateDialog {...baseProps} open onCreated={onCreated} onClose={onClose} />)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("describes the event dialog for assistive technology", () => {
    render(<EventCreateDialog {...baseProps} />)

    const dialog = screen.getByRole("dialog")
    const descriptionId = dialog.getAttribute("aria-describedby")
    expect(descriptionId).toBe("event-create-dialog-description")
    expect(document.getElementById(descriptionId!)).toHaveTextContent(
      "events:dialogs.create.description"
    )
  })

  it("keeps the event draft open while asynchronous creation is pending", async () => {
    const user = userEvent.setup()
    let resolveCreate!: (value: void | PromiseLike<void>) => void
    const onCreated = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve
        })
    )
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)
    await user.type(fieldByLabel("events:form.title"), "Wait for event creation")
    await user.type(fieldByLabel("events:form.location"), "Campus hall")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")

    await user.click(screen.getByRole("button", { name: "common:buttons.create" }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce())

    const createButton = screen.getByRole("button", { name: "common:buttons.create" })
    // A busy submit keeps focus but cannot be activated again.
    expect(createButton).toHaveAttribute("aria-disabled", "true")
    expect(createButton).toHaveAttribute("aria-busy", "true")
    await user.click(createButton)
    expect(onCreated).toHaveBeenCalledOnce()
    expect(fieldByLabel("events:form.title")).toBeDisabled()
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toBeDisabled()
    await user.keyboard("{Escape}")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => resolveCreate(undefined))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("keeps the event draft and reports asynchronous creation failures", async () => {
    const user = userEvent.setup()
    const failure = new Error("event creation failed")
    const rejectedCreate = Promise.reject(failure)
    // Attach a handler so the baseline implementation can report the missing
    // UI behavior without creating an unhandled-rejection warning.
    void rejectedCreate.catch(() => undefined)
    const onCreated = vi.fn(() => rejectedCreate)
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)
    await user.type(fieldByLabel("events:form.title"), "Retry event creation")
    await user.type(fieldByLabel("events:form.location"), "Campus hall")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")

    await user.click(screen.getByRole("button", { name: "common:buttons.create" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("common:errors.generic")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(fieldByLabel("events:form.title")).toHaveValue("Retry event creation")
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "common:buttons.create" })).toHaveFocus()
    })
  })

  it("ignores a file-input change when no file was selected", () => {
    // Keep the invalid-file mutation deterministic: Stryker's `if (file)` ->
    // `if (true)` must reach the upload path without jsdom throwing because it
    // does not provide URL.createObjectURL. The production contract remains
    // unchanged: an empty selection must never create a preview or upload.
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const previousCreate = urlCtor.createObjectURL
    const previousRevoke = urlCtor.revokeObjectURL
    const createObjectURL = vi
      .fn<(object: unknown) => string>()
      .mockReturnValue("blob:unexpected-empty-selection")
    const revokeObjectURL = vi.fn()
    urlCtor.createObjectURL = createObjectURL
    urlCtor.revokeObjectURL = revokeObjectURL

    try {
      render(<EventCreateDialog {...baseProps} />)
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!

      fireEvent.change(fileInput, { target: { files: [] } })
      fireEvent.change(fileInput, { target: { files: null } })

      expect(createObjectURL).not.toHaveBeenCalled()
      expect(uploadEventImage).not.toHaveBeenCalled()
    } finally {
      urlCtor.createObjectURL = previousCreate
      urlCtor.revokeObjectURL = previousRevoke
    }
  })

  it("revokes no preview when closing without an image", () => {
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    const { unmount } = render(<EventCreateDialog {...baseProps} />)

    unmount()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    revokeObjectURL.mockRestore()
  })

  it("confirms discard when only an image is selected and clears preview on discard", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const previousCreate = urlCtor.createObjectURL
    const previousRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi.fn(() => "blob:discard-image")
    const revokeObjectURL = vi.fn()
    urlCtor.revokeObjectURL = revokeObjectURL

    try {
      render(<EventCreateDialog {...baseProps} onClose={onClose} />)
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(input, new File([PNG_BYTES], "close.png", { type: "image/png" }))
      expect(await screen.findByAltText("events:alt.preview")).toHaveAttribute(
        "src",
        "blob:discard-image"
      )

      await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
      expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

      expect(onClose).toHaveBeenCalledOnce()
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:discard-image")
    } finally {
      urlCtor.createObjectURL = previousCreate
      urlCtor.revokeObjectURL = previousRevoke
    }
  })

  it("keeps Russian and English localized drafts independent", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    const { rerender } = render(
      <EventCreateDialog {...baseProps} language="en" onCreated={onCreated} />
    )

    await user.type(fieldByLabel("events:form.title_en"), "English title")
    await user.type(fieldByLabel("events:form.location_en"), "English hall")

    rerender(<EventCreateDialog {...baseProps} language="ru" onCreated={onCreated} />)
    expect(fieldByLabel("events:form.title")).toHaveValue("")
    expect(fieldByLabel("events:form.location")).toHaveValue("")
    await user.type(fieldByLabel("events:form.title"), "Русское название")
    await user.type(fieldByLabel("events:form.location"), "Русский зал")

    rerender(<EventCreateDialog {...baseProps} language="en" onCreated={onCreated} />)
    expect(fieldByLabel("events:form.title_en")).toHaveValue("English title")
    expect(fieldByLabel("events:form.location_en")).toHaveValue("English hall")

    rerender(<EventCreateDialog {...baseProps} language="ru" onCreated={onCreated} />)
    expect(fieldByLabel("events:form.title")).toHaveValue("Русское название")
    expect(fieldByLabel("events:form.location")).toHaveValue("Русский зал")
  })

  it("keeps localized optional description and event type values independent", async () => {
    const user = userEvent.setup()
    const { rerender } = render(<EventCreateDialog {...baseProps} language="en" />)

    await user.type(fieldByLabel("events:form.description_en"), "English details")
    await user.type(fieldByLabel("events:form.type_en"), "Lecture")
    rerender(<EventCreateDialog {...baseProps} language="ru" />)
    expect(fieldByLabel("events:form.description")).toHaveValue("")
    expect(fieldByLabel("events:form.type")).toHaveValue("")

    await user.type(fieldByLabel("events:form.description"), "Русские детали")
    await user.type(fieldByLabel("events:form.type"), "Лекция")
    rerender(<EventCreateDialog {...baseProps} language="en" />)
    expect(fieldByLabel("events:form.description_en")).toHaveValue("English details")
    expect(fieldByLabel("events:form.type_en")).toHaveValue("Lecture")
  })

  it("confirms before discarding a dirty draft from Cancel, Escape, or the backdrop", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onClose={onClose} />)

    await user.type(fieldByLabel("events:form.title"), "Temporary title")
    await user.type(fieldByLabel("events:form.location"), "Temporary hall")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))

    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "common:buttons.keepEditing" }))
    expect(fieldByLabel("events:form.title")).toHaveValue("Temporary title")

    await user.keyboard("{Escape}")
    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.keepEditing" }))

    const backdrop = document.querySelector('[role="presentation"] > div')
    if (!(backdrop instanceof HTMLElement)) throw new Error("Dialog backdrop not found")
    fireEvent.click(backdrop)
    expect(screen.getByText("common:dialogs.unsavedChanges.description")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(fieldByLabel("events:form.title")).toHaveValue("")
    expect(fieldByLabel("events:form.location")).toHaveValue("")
  })

  it("rejects equal start and end timestamps", async () => {
    const user = userEvent.setup()
    render(<EventCreateDialog {...baseProps} />)

    await user.type(fieldByLabel("events:form.title"), "Equal dates")
    await user.type(fieldByLabel("events:form.location"), "Hall E")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T10:00")

    expect(screen.getByText("events:form.errors.endsBeforeStarts")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeDisabled()
  })

  it("submits an English-only event with base title, location, description, and type populated", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    render(<EventCreateDialog {...baseProps} language="en" onCreated={onCreated} />)

    await user.type(fieldByLabel("events:form.title_en"), "Only English")
    await user.type(fieldByLabel("events:form.description_en"), "English talk details")
    await user.type(fieldByLabel("events:form.type_en"), "Workshop")
    await user.type(fieldByLabel("events:form.location_en"), "English room")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")

    const submit = screen.getByRole("button", { name: "common:buttons.create" })
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Only English",
        title_en: "Only English",
        description: "English talk details",
        description_en: "English talk details",
        event_type: "Workshop",
        event_type_en: "Workshop",
        location: "English room",
        location_en: "English room",
      })
    )
  })

  it("also enables a Russian-only draft when English fallbacks are empty", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    render(<EventCreateDialog {...baseProps} language="ru" onCreated={onCreated} />)

    await user.type(fieldByLabel("events:form.title"), "Русское название")
    await user.type(fieldByLabel("events:form.location"), "Русский зал")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")

    expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "common:buttons.create" }))
    expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Русское название", location: "Русский зал" })
    )
  })

  it("keeps date validation clear until both timestamps are present", async () => {
    const user = userEvent.setup()
    render(<EventCreateDialog {...baseProps} />)

    await user.type(fieldByLabel("events:form.title"), "Partial dates")
    await user.type(fieldByLabel("events:form.location"), "Hall F")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")

    expect(screen.queryByText("events:form.errors.endsBeforeStarts")).not.toBeInTheDocument()
  })

  it("revokes the preview Blob URL when unmounting with a selected image", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unmounted")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
    try {
      const user = userEvent.setup()
      const { unmount } = render(<EventCreateDialog {...baseProps} />)
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      await user.upload(input, new File([PNG_BYTES], "unmounted.png", { type: "image/png" }))
      expect(await screen.findByAltText("events:alt.preview")).toHaveAttribute(
        "src",
        "blob:unmounted"
      )

      unmount()
      expect(revokeObjectUrl).toHaveBeenCalledWith("blob:unmounted")
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
    }
  })

  it("revalidates the campus timezone inside the submit handler", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)

    await user.type(fieldByLabel("events:form.title"), "Timezone race")
    await user.type(fieldByLabel("events:form.location"), "Hall K")
    await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
    await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")
    const createButton = screen.getByRole("button", { name: "common:buttons.create" })
    expect(createButton).toBeEnabled()

    const unavailableTimezone = eventDateTime.resolveCampusEventDateRange(
      "2026-01-15T10:00",
      "2026-01-15T11:00",
      null
    )
    const resolveRange = vi
      .spyOn(eventDateTime, "resolveCampusEventDateRange")
      .mockReturnValue(unavailableTimezone)
    try {
      fireEvent.click(createButton)
      expect(resolveRange).toHaveBeenCalled()
    } finally {
      resolveRange.mockRestore()
    }

    expect(onCreated).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("reactivates focus containment after Escape during pending creation", async () => {
    const user = userEvent.setup()
    let resolveCreate!: (value: void | PromiseLike<void>) => void
    const onCreated = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve
        })
    )
    const onClose = vi.fn()
    const outsideAction = document.createElement("button")
    outsideAction.type = "button"
    outsideAction.textContent = "Outside action"
    document.body.append(outsideAction)

    try {
      render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)
      await user.type(fieldByLabel("events:form.title"), "Keep focus trapped")
      await user.type(fieldByLabel("events:form.location"), "Campus hall")
      await user.type(fieldByLabel("events:form.start"), "2026-01-15T10:00")
      await user.type(fieldByLabel("events:form.end"), "2026-01-15T11:00")
      await user.click(screen.getByRole("button", { name: "common:buttons.create" }))
      await waitFor(() => expect(onCreated).toHaveBeenCalledOnce())

      await user.keyboard("{Escape}")
      expect(screen.getByRole("dialog")).toBeInTheDocument()
      expect(fieldByLabel("events:form.title")).toHaveValue("Keep focus trapped")
      expect(onClose).not.toHaveBeenCalled()

      outsideAction.focus()
      await waitFor(() => {
        expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement)
        expect(outsideAction).not.toHaveFocus()
      })
      await user.keyboard("{Tab}")
      expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement)

      await act(async () => resolveCreate(undefined))
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    } finally {
      outsideAction.remove()
    }
  })

  it("names the create dialog from its visible title", () => {
    render(<EventCreateDialog {...baseProps} />)

    expect(screen.getByRole("dialog", { name: "events:dialogs.create.title" })).toBeInTheDocument()
  })

  it("names discard confirmation and restores the create name when editing resumes", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<EventCreateDialog {...baseProps} onClose={onClose} />)

    await user.type(fieldByLabel("events:form.title"), "Preserved draft")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))

    expect(
      screen.getByRole("dialog", { name: "common:dialogs.unsavedChanges.title" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "events:dialogs.create.title" })
    ).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "common:buttons.keepEditing" }))

    expect(screen.getByRole("dialog", { name: "events:dialogs.create.title" })).toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "common:dialogs.unsavedChanges.title" })
    ).not.toBeInTheDocument()
    expect(fieldByLabel("events:form.title")).toHaveValue("Preserved draft")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("awaits a pending header check before creating, refuses invalid files, and ignores stale closes", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi.fn(() => "blob:deferred-create")
    urlCtor.revokeObjectURL = vi.fn()
    const makeDeferredFile = (name: string) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pending = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const file = new File([PNG_BYTES], name, { type: "image/png" })
      vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
      return { file, resolveBuffer }
    }
    const fill = () => {
      fireEvent.change(fieldByLabel("events:form.title"), { target: { value: "Deferred" } })
      fireEvent.change(fieldByLabel("events:form.location"), { target: { value: "Hall Q" } })
      fireEvent.change(fieldByLabel("events:form.start"), { target: { value: "2030-01-15T10:00" } })
      fireEvent.change(fieldByLabel("events:form.end"), { target: { value: "2030-01-15T11:00" } })
    }

    try {
      const onCreated = vi.fn().mockResolvedValue(undefined)
      const onClose = vi.fn()
      const view = render(
        <EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />
      )
      fill()
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      const form = formOf(screen.getByRole("button", { name: "common:buttons.create" }))

      const valid = makeDeferredFile("valid.png")
      fireEvent.change(input, { target: { files: [valid.file] } })
      fireEvent.submit(form)
      fireEvent.submit(form)
      expect(onCreated).not.toHaveBeenCalled()

      await act(async () => {
        valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
      })
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      expect(onCreated).toHaveBeenCalledTimes(1)
      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Deferred" }),
        expect.objectContaining({ imageFile: valid.file })
      )

      onCreated.mockClear()
      onClose.mockClear()
      fill()
      const refused = makeDeferredFile("fake.png")
      fireEvent.change(input, { target: { files: [refused.file] } })
      fireEvent.submit(form)
      await act(async () => {
        refused.resolveBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x18]).buffer)
      })
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "news:form.validation.imageFormats"
      )
      expect(onCreated).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "common:buttons.create" })).toBeEnabled()

      const closed = makeDeferredFile("closed.png")
      fireEvent.change(input, { target: { files: [closed.file] } })
      fireEvent.submit(form)
      view.rerender(
        <EventCreateDialog {...baseProps} open={false} onCreated={onCreated} onClose={onClose} />
      )
      await act(async () => {
        closed.resolveBuffer(PNG_BYTES.buffer.slice(0))
      })
      expect(onCreated).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })

  it("keeps a pending header check alive when Escape is pressed during submit", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi.fn(() => "blob:deferred-escape")
    urlCtor.revokeObjectURL = vi.fn()
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pending = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const valid = {
      file: new File([PNG_BYTES], "escape-submit.png", { type: "image/png" }),
      resolveBuffer,
    }
    vi.spyOn(valid.file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)

    try {
      const user = userEvent.setup()
      const onCreated = vi.fn().mockResolvedValue(undefined)
      const onClose = vi.fn()
      render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)

      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(input, { target: { files: [valid.file] } })
      fireEvent.change(fieldByLabel("events:form.title"), { target: { value: "Deferred escape" } })
      fireEvent.change(fieldByLabel("events:form.location"), { target: { value: "Hall E" } })
      fireEvent.change(fieldByLabel("events:form.start"), { target: { value: "2030-01-15T10:00" } })
      fireEvent.change(fieldByLabel("events:form.end"), { target: { value: "2030-01-15T11:00" } })

      const createButton = screen.getByRole("button", { name: "common:buttons.create" })
      await user.click(createButton)
      await waitFor(() => expect(createButton).toHaveAttribute("aria-busy", "true"))

      await user.keyboard("{Escape}")
      expect(onCreated).not.toHaveBeenCalled()

      await act(async () => {
        valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
        await Promise.resolve()
      })

      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      expect(onCreated).toHaveBeenCalledTimes(1)
      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Deferred escape" }),
        expect.objectContaining({ imageFile: valid.file })
      )
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })

  it("keeps a pending header check when returning from discard confirmation", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi.fn(() => "blob:deferred-keep-editing")
    urlCtor.revokeObjectURL = vi.fn()
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pending = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const valid = {
      file: new File([PNG_BYTES], "keep-editing.png", { type: "image/png" }),
      resolveBuffer,
    }
    vi.spyOn(valid.file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)

    try {
      const user = userEvent.setup()
      const onCreated = vi.fn().mockResolvedValue(undefined)
      const onClose = vi.fn()
      render(<EventCreateDialog {...baseProps} onCreated={onCreated} onClose={onClose} />)

      await user.type(fieldByLabel("events:form.title"), "Keep editing")
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(input, { target: { files: [valid.file] } })

      await user.keyboard("{Escape}")
      expect(
        screen.getByRole("dialog", { name: "common:dialogs.unsavedChanges.title" })
      ).toBeInTheDocument()
      const keepEditingButton = screen.getByRole("button", { name: "common:buttons.keepEditing" })
      expect(keepEditingButton).toHaveFocus()
      await user.click(keepEditingButton)
      const form = document.querySelector("form")!
      expect(form).toContainElement(document.activeElement as HTMLElement)

      await act(async () => {
        valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
        await Promise.resolve()
      })

      expect(await screen.findByAltText("events:alt.preview")).toBeInTheDocument()

      fireEvent.change(fieldByLabel("events:form.location"), { target: { value: "Hall K" } })
      fireEvent.change(fieldByLabel("events:form.start"), { target: { value: "2030-01-15T10:00" } })
      fireEvent.change(fieldByLabel("events:form.end"), { target: { value: "2030-01-15T11:00" } })
      await user.click(screen.getByRole("button", { name: "common:buttons.create" }))

      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Keep editing" }),
        expect.objectContaining({ imageFile: valid.file })
      )
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })

  it("links the focused keep-editing button to the discard confirmation description", async () => {
    const user = userEvent.setup()
    render(<EventCreateDialog {...baseProps} onCreated={vi.fn()} onClose={vi.fn()} />)

    await user.type(fieldByLabel("events:form.title"), "Unsaved event")
    await user.keyboard("{Escape}")

    expect(
      screen.getByRole("dialog", { name: "common:dialogs.unsavedChanges.title" })
    ).toBeInTheDocument()
    const keepEditingButton = screen.getByRole("button", { name: "common:buttons.keepEditing" })
    expect(keepEditingButton).toHaveFocus()
    expect(keepEditingButton).toHaveAccessibleDescription(
      "common:dialogs.unsavedChanges.description"
    )
  })

  it("calls onDiscardCreatedEvent only when discarding a draft whose event was already created", async () => {
    const urlCtor = URL as unknown as {
      createObjectURL?: (obj: unknown) => string
      revokeObjectURL?: (url: string) => void
    }
    const prevCreate = urlCtor.createObjectURL
    const prevRevoke = urlCtor.revokeObjectURL
    urlCtor.createObjectURL = vi.fn(() => "blob:discard-created")
    urlCtor.revokeObjectURL = vi.fn()

    try {
      const user = userEvent.setup()
      const onDiscardCreatedEvent = vi.fn()
      const onClose = vi.fn()
      const onCreated = vi.fn().mockRejectedValueOnce(new EventImageAttachError("event-uuid-12"))

      render(
        <EventCreateDialog
          {...baseProps}
          onCreated={onCreated}
          onClose={onClose}
          onDiscardCreatedEvent={onDiscardCreatedEvent}
        />
      )

      await user.type(fieldByLabel("events:form.title"), "Draft only")
      await user.keyboard("{Escape}")
      await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(onDiscardCreatedEvent).not.toHaveBeenCalled()

      await user.type(fieldByLabel("events:form.title"), "Created draft")
      await user.type(fieldByLabel("events:form.location"), "Hall D")
      await user.type(fieldByLabel("events:form.start"), "2030-01-15T10:00")
      await user.type(fieldByLabel("events:form.end"), "2030-01-15T11:00")
      await user.upload(
        document.querySelector<HTMLInputElement>('input[type="file"]')!,
        new File([PNG_BYTES], "cover.png", { type: "image/png" })
      )
      await screen.findByAltText("events:alt.preview")

      await user.click(screen.getByRole("button", { name: "common:buttons.create" }))
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "events:detail.upload.errors.failed"
      )

      await user.keyboard("{Escape}")
      await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

      expect(onClose).toHaveBeenCalledTimes(2)
      expect(onDiscardCreatedEvent).toHaveBeenCalledOnce()
      expect(onDiscardCreatedEvent).toHaveBeenCalledWith("event-uuid-12")
    } finally {
      urlCtor.createObjectURL = prevCreate
      urlCtor.revokeObjectURL = prevRevoke
    }
  })
})
