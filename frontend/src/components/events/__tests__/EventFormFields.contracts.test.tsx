import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ComponentProps } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import { EventFormFields } from "@/components/events/EventFormFields"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import enNews from "@/i18n/locales/en/news.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { deferred } from "@/tests/helpers/testHarness"

type ImageProps = ComponentProps<typeof EventFormFields>["image"]

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const baseValues: ComponentProps<typeof EventFormFields>["values"] = {
  title: "Open Lecture",
  event_type: "Lecture",
  description: "Overview",
  starts_at: "2026-06-15T10:00",
  ends_at: "2026-06-15T12:00",
  location: "Auditorium 1",
  speaker: "Dr. Example",
}

const makeDeferredFile = (name: string) => {
  const buffer = deferred<ArrayBuffer>()
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => buffer.promise } as Blob)
  return { file, resolveBuffer: (value: ArrayBuffer) => buffer.resolve(value) }
}

function renderFields(imageOverrides: Partial<ImageProps> = {}) {
  const onClear = vi.fn()
  const onSelect = vi.fn()
  const i18n = createLazyI18n({ events: enEvents, common: enCommon, news: enNews })
  const build = (overrides: Partial<ImageProps>) => (
    <I18nextProvider i18n={i18n}>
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
          ...overrides,
        }}
      />
    </I18nextProvider>
  )
  const view = render(build(imageOverrides))
  const fileInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')
  if (!fileInput) throw new Error("Expected file input in EventFormFields")
  return {
    ...view,
    fileInput,
    onClear,
    onSelect,
    rerenderImage: (overrides: Partial<ImageProps>) => view.rerender(build(overrides)),
  }
}

describe("EventFormFields contracts", () => {
  it("lazily loads the news namespace for photo validation messages", async () => {
    const { fileInput } = renderFields()
    const gif = new File([new Uint8Array(12)], "anim.gif", { type: "image/gif" })

    fireEvent.change(fileInput, { target: { files: [gif] } })

    expect(await screen.findByRole("alert")).toHaveTextContent(enNews.form.validation.imageFormats)
  })

  it("calls the latest onPendingCheck callback on unmount", () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerenderImage, unmount } = renderFields({ onPendingCheck: first })

    rerenderImage({ onPendingCheck: second })
    unmount()

    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("clears pending state on Clear and unmount so late settlements stay silent", async () => {
    const onPendingCheck = vi.fn()
    const { fileInput, unmount } = renderFields({ onPendingCheck })

    const cleared = makeDeferredFile("cleared.png")
    fireEvent.change(fileInput, { target: { files: [cleared.file] } })
    onPendingCheck.mockClear()
    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.clear }))
    await act(async () => {
      cleared.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)

    const unmounted = makeDeferredFile("unmounted.png")
    fireEvent.change(fileInput, { target: { files: [unmounted.file] } })
    onPendingCheck.mockClear()
    unmount()
    await act(async () => {
      unmounted.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("keeps pending state when a superseded check settles before the active one", async () => {
    const onPendingCheck = vi.fn()
    const { fileInput, onSelect } = renderFields({ onPendingCheck })

    const stale = makeDeferredFile("stale.png")
    const fresh = makeDeferredFile("fresh.png")
    fireEvent.change(fileInput, { target: { files: [stale.file] } })
    fireEvent.change(fileInput, { target: { files: [fresh.file] } })
    onPendingCheck.mockClear()

    await act(async () => {
      stale.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    expect(onPendingCheck).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()

    await act(async () => {
      fresh.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith(fresh.file))
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("shows only the refusal alert when both image.failed and a refusal are active", async () => {
    const { fileInput } = renderFields({ failed: true })
    expect(screen.getByRole("alert")).toHaveTextContent(enEvents.detail.upload.errors.failed)

    const gif = new File([new Uint8Array(12)], "anim.gif", { type: "image/gif" })
    fireEvent.change(fileInput, { target: { files: [gif] } })

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert")
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toHaveTextContent(enNews.form.validation.imageFormats)
    })
  })
})
