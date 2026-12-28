import { fireEvent, render, screen } from "@testing-library/react"
import type { ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"

import { EventFormFields } from "@/components/events/EventFormFields"
import { MAX_IMAGE_UPLOAD_BYTES } from "@/constants/uploads"
import i18n from "@/i18n/config"

type ImageProps = ComponentProps<typeof EventFormFields>["image"]

const baseValues: ComponentProps<typeof EventFormFields>["values"] = {
  title: "Open Lecture",
  event_type: "Lecture",
  description: "Overview of campus research",
  starts_at: "2026-06-15T10:00",
  ends_at: "2026-06-15T12:00",
  location: "Auditorium 1",
  speaker: "Dr. Example",
}

function renderFields(imageOverrides: Partial<ImageProps>) {
  const onClear = vi.fn()
  const onSelect = vi.fn()
  const view = render(
    <EventFormFields
      language="en"
      values={baseValues}
      onFieldChange={vi.fn()}
      errors={{}}
      disabled={false}
      descriptionId="event-form-description"
      description="Enter event details."
      image={{
        previewUrl: null,
        uploading: false,
        failed: false,
        disabled: false,
        onSelect,
        onClear,
        ...imageOverrides,
      }}
    />
  )
  const fileInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')
  if (!fileInput) throw new Error("Expected file input in EventFormFields")
  return { ...view, fileInput, onClear, onSelect }
}

describe("EventFormFields image control availability", () => {
  it("disables upload, clear, and file input when uploading is true and disabled is false", () => {
    const { fileInput } = renderFields({ uploading: true, disabled: false })

    expect(screen.getByRole("button", { name: "Uploading…" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled()
    expect(fileInput).toBeDisabled()
  })

  it("disables upload, clear, and file input when disabled is true and uploading is false", () => {
    const { fileInput } = renderFields({ uploading: false, disabled: true })

    expect(screen.getByRole("button", { name: "Upload image" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled()
    expect(fileInput).toBeDisabled()
  })

  it("enables upload, clear, and file input when neither uploading nor disabled is true", () => {
    const { fileInput } = renderFields({ uploading: false, disabled: false })

    expect(screen.getByRole("button", { name: "Upload image" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Clear" })).toBeEnabled()
    expect(fileInput).toBeEnabled()
  })
})

describe("EventFormFields photo check", () => {
  const photo = (type: string, size = 4) => new File([new Uint8Array(size)], "photo", { type })
  const choose = (input: HTMLInputElement, file: File) =>
    fireEvent.change(input, { target: { files: [file] } })

  it.each([
    ["a GIF", photo("image/gif"), "news:form.validation.imageFormats"],
    [
      "a photo above 5 MB",
      photo("image/png", MAX_IMAGE_UPLOAD_BYTES + 1),
      "news:form.validation.imageMaxSize",
    ],
  ])("says why %s is not taken", (_name, file, reason) => {
    const { fileInput, onSelect } = renderFields({})

    choose(fileInput, file)

    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t(reason))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("takes a photo at the limit and drops the reason shown before it", () => {
    const { fileInput, onSelect } = renderFields({})
    choose(fileInput, photo("image/gif"))
    const accepted = photo("image/webp", MAX_IMAGE_UPLOAD_BYTES)

    choose(fileInput, accepted)

    expect(onSelect).toHaveBeenCalledExactlyOnceWith(accepted)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(fileInput).toHaveAttribute("accept", "image/jpeg,image/png,image/webp")
  })

  it("drops the reason with Clear", () => {
    const { fileInput, onClear } = renderFields({})
    choose(fileInput, photo("text/plain"))

    fireEvent.click(screen.getByRole("button", { name: "Clear" }))

    expect(onClear).toHaveBeenCalledOnce()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
