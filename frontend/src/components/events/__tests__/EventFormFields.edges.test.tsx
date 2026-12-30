import { act, fireEvent, render, screen } from "@testing-library/react"
import type { ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"

import { EventFormFields } from "@/components/events/EventFormFields"

type ImageProps = ComponentProps<typeof EventFormFields>["image"]
type PendingCheckFn = ReturnType<typeof vi.fn<(pending: Promise<File | null> | null) => void>>

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const baseValues: ComponentProps<typeof EventFormFields>["values"] = {
  title: "Open Lecture",
  event_type: "Lecture",
  description: "Overview of campus research",
  starts_at: "2026-06-15T10:00",
  ends_at: "2026-06-15T12:00",
  location: "Auditorium 1",
  speaker: "Dr. Example",
}

function renderFields(imageOverrides: Partial<ImageProps> = {}) {
  const onClear = vi.fn<() => void>()
  const onSelect = vi.fn<(file: File) => void>()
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

function makeDeferredFile(name: string) {
  let resolveBuffer!: (buffer: ArrayBuffer) => void
  const pending = new Promise<ArrayBuffer>((resolve) => {
    resolveBuffer = resolve
  })
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
  return { file, resolveBuffer }
}

function lastPendingPromise(onPendingCheck: PendingCheckFn): Promise<File | null> {
  const value = onPendingCheck.mock.calls.at(-1)?.[0]
  if (!(value instanceof Promise)) {
    throw new Error("Expected onPendingCheck to be called with a Promise")
  }
  return value
}

const choose = (input: HTMLInputElement, file: File) =>
  fireEvent.change(input, { target: { files: [file] } })

describe("EventFormFields pending check edge cases", () => {
  it.each(["clear", "unmount"] as const)(
    "invalidates an earlier pending pick as well as the latest on %s",
    async (action) => {
      const onPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
      const view = renderFields({ onPendingCheck })
      const first = makeDeferredFile(`${action}-first.png`)
      const second = makeDeferredFile(`${action}-second.png`)

      choose(view.fileInput, first.file)
      const firstPromise = lastPendingPromise(onPendingCheck)
      choose(view.fileInput, second.file)
      const secondPromise = lastPendingPromise(onPendingCheck)

      if (action === "clear") fireEvent.click(screen.getByRole("button", { name: "Clear" }))
      else view.unmount()

      await act(async () => {
        first.resolveBuffer(PNG_BYTES.buffer.slice(0))
        second.resolveBuffer(PNG_BYTES.buffer.slice(0))
        await Promise.all([firstPromise, secondPromise])
        await Promise.resolve()
      })
      expect(await firstPromise).toBeNull()
      expect(await secondPromise).toBeNull()
      expect(view.onSelect).not.toHaveBeenCalled()
    }
  )
})
