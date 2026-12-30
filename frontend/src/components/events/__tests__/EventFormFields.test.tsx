import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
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
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const WEBP_BYTES = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ])
  const emptyJpeg = () => new File([], "empty.jpg", { type: "image/jpeg" })
  const fakeHeicAsJpeg = () =>
    new File(
      [new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])],
      "photo.jpg",
      { type: "image/jpeg" }
    )
  const photo = (type: string, size = 12) => {
    const bytes = new Uint8Array(size)
    if (type === "image/png") bytes.set(PNG_BYTES)
    if (type === "image/webp") bytes.set(WEBP_BYTES)
    return new File([bytes], "photo", { type })
  }
  const choose = (input: HTMLInputElement, file: File) =>
    fireEvent.change(input, { target: { files: [file] } })

  it.each([
    ["a GIF", photo("image/gif"), "news:form.validation.imageFormats"],
    [
      "a photo above 5 MB",
      photo("image/png", MAX_IMAGE_UPLOAD_BYTES + 1),
      "news:form.validation.imageMaxSize",
    ],
  ])("says why %s is not taken", async (_name, file, reason) => {
    const { fileInput, onSelect } = renderFields({})

    choose(fileInput, file)

    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t(reason))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("takes a photo at the limit and drops the reason shown before it", async () => {
    const { fileInput, onSelect } = renderFields({})
    choose(fileInput, photo("image/gif"))
    const accepted = photo("image/webp", MAX_IMAGE_UPLOAD_BYTES)

    choose(fileInput, accepted)

    await waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith(accepted))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(fileInput).toHaveAttribute("accept", "image/jpeg,image/png,image/webp")
  })

  it("drops the reason with Clear", async () => {
    const { fileInput, onClear } = renderFields({})
    choose(fileInput, photo("text/plain"))
    await screen.findByRole("alert")

    fireEvent.click(screen.getByRole("button", { name: "Clear" }))

    expect(onClear).toHaveBeenCalledOnce()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each([
    ["an empty file", emptyJpeg, "common:errors.emptyFile"],
    ["a HEIC file renamed to .jpg", fakeHeicAsJpeg, "news:form.validation.imageFormats"],
  ])("rejects %s and does not select it", async (_name, createFile, reason) => {
    const { fileInput, onSelect } = renderFields({})

    choose(fileInput, createFile())

    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t(reason))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("reports pending header checks and drops stale picks on replace, Clear, and unmount", async () => {
    const makeDeferredFile = (name: string) => {
      let resolveBuffer!: (buffer: ArrayBuffer) => void
      const pending = new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve
      })
      const file = new File([PNG_BYTES], name, { type: "image/png" })
      vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
      return { file, resolveBuffer }
    }

    const onPendingCheck = vi.fn()
    const { fileInput, onSelect, unmount } = renderFields({ onPendingCheck })

    const stale = makeDeferredFile("stale.png")
    const fresh = makeDeferredFile("fresh.png")
    choose(fileInput, stale.file)
    expect(onPendingCheck).toHaveBeenLastCalledWith(expect.any(Promise))

    choose(fileInput, fresh.file)
    await act(async () => {
      stale.resolveBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x18]).buffer)
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()

    await act(async () => {
      fresh.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith(fresh.file))
    expect(onPendingCheck).toHaveBeenLastCalledWith(null)

    const cleared = makeDeferredFile("cleared.png")
    choose(fileInput, cleared.file)
    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    expect(onPendingCheck).toHaveBeenLastCalledWith(null)
    await act(async () => {
      cleared.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    expect(onSelect).toHaveBeenCalledTimes(1)

    const unmounted = makeDeferredFile("unmounted.png")
    choose(fileInput, unmounted.file)
    onPendingCheck.mockClear()
    unmount()
    expect(onPendingCheck).toHaveBeenCalledWith(null)
    await act(async () => {
      unmounted.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it("notifies the latest pending check callback when the check finishes after a callback change", async () => {
    let resolveBuffer!: (buffer: ArrayBuffer) => void
    const pending = new Promise<ArrayBuffer>((resolve) => {
      resolveBuffer = resolve
    })
    const file = new File([PNG_BYTES], "callback-update.png", { type: "image/png" })
    vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)

    const onSelect = vi.fn()
    const onClear = vi.fn()
    const firstOnPendingCheck = vi.fn()
    const secondOnPendingCheck = vi.fn()
    const build = (onPendingCheck: (check: Promise<File | null> | null) => void) => (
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
          onPendingCheck,
        }}
      />
    )

    const view = render(build(firstOnPendingCheck))
    const fileInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected file input in EventFormFields")

    choose(fileInput, file)
    expect(firstOnPendingCheck).toHaveBeenLastCalledWith(expect.any(Promise))

    view.rerender(build(secondOnPendingCheck))

    await act(async () => {
      resolveBuffer(PNG_BYTES.buffer.slice(0))
      await pending
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    await waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith(file))
    expect(secondOnPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
    expect(firstOnPendingCheck).not.toHaveBeenCalledWith(null)
  })
})
