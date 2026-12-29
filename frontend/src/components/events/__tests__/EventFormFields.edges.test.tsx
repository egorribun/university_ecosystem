import { act, fireEvent, render, screen } from "@testing-library/react"
import type { ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"

import { EventFormFields } from "@/components/events/EventFormFields"
import i18n from "@/i18n/config"

type ImageProps = ComponentProps<typeof EventFormFields>["image"]
type PendingCheckFn = ReturnType<typeof vi.fn<(pending: Promise<File | null> | null) => void>>

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const INVALID_HEADER_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18])

const baseValues: ComponentProps<typeof EventFormFields>["values"] = {
  title: "Open Lecture",
  event_type: "Lecture",
  description: "Overview of campus research",
  starts_at: "2026-06-15T10:00",
  ends_at: "2026-06-15T12:00",
  location: "Auditorium 1",
  speaker: "Dr. Example",
}

function buildFields(
  overrides: {
    values?: Partial<ComponentProps<typeof EventFormFields>["values"]>
    image?: Partial<ImageProps>
    onSelect?: ReturnType<typeof vi.fn<(file: File) => void>>
    onClear?: ReturnType<typeof vi.fn<() => void>>
  } = {}
) {
  const onSelect = overrides.onSelect ?? vi.fn<(file: File) => void>()
  const onClear = overrides.onClear ?? vi.fn<() => void>()
  return (
    <EventFormFields
      language="en"
      values={{ ...baseValues, ...overrides.values }}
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
        ...overrides.image,
      }}
    />
  )
}

function renderFields(imageOverrides: Partial<ImageProps> = {}) {
  const onClear = vi.fn<() => void>()
  const onSelect = vi.fn<(file: File) => void>()
  const view = render(buildFields({ image: imageOverrides, onSelect, onClear }))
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
  it("notifies the latest onPendingCheck callback when unmounting after rerender", async () => {
    const firstOnPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const secondOnPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const { fileInput, onSelect, onClear, rerender, unmount } = renderFields({
      onPendingCheck: firstOnPendingCheck,
    })
    const deferred = makeDeferredFile("unmount-rerender.png")

    choose(fileInput, deferred.file)
    const pending = lastPendingPromise(firstOnPendingCheck)
    firstOnPendingCheck.mockClear()

    rerender(
      buildFields({
        onSelect,
        onClear,
        image: { onPendingCheck: secondOnPendingCheck },
      })
    )
    expect(firstOnPendingCheck).not.toHaveBeenCalled()

    unmount()
    expect(firstOnPendingCheck).not.toHaveBeenCalled()
    expect(secondOnPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
    secondOnPendingCheck.mockClear()

    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await pending
      await Promise.resolve()
    })
    expect(await pending).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
    expect(firstOnPendingCheck).not.toHaveBeenCalled()
    expect(secondOnPendingCheck).not.toHaveBeenCalled()
  })

  it("keeps an in-flight check alive across rerenders with the same callback", async () => {
    const onPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const { fileInput, onSelect, onClear, rerender } = renderFields({ onPendingCheck })
    const deferred = makeDeferredFile("rerender.png")

    choose(fileInput, deferred.file)
    const pending = lastPendingPromise(onPendingCheck)
    onPendingCheck.mockClear()

    rerender(
      buildFields({
        values: { title: "Updated lecture" },
        onSelect,
        onClear,
        image: { onPendingCheck },
      })
    )
    expect(onPendingCheck).not.toHaveBeenCalled()

    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await pending
      await Promise.resolve()
    })
    expect(await pending).toBe(deferred.file)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(deferred.file)
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("does not clear onPendingCheck when a superseded check settles before the latest", async () => {
    const onPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const { fileInput, onSelect } = renderFields({ onPendingCheck })
    const stale = makeDeferredFile("stale.png")
    const fresh = makeDeferredFile("fresh.png")

    choose(fileInput, stale.file)
    const stalePromise = lastPendingPromise(onPendingCheck)
    choose(fileInput, fresh.file)
    const freshPromise = lastPendingPromise(onPendingCheck)
    onPendingCheck.mockClear()

    await act(async () => {
      stale.resolveBuffer(INVALID_HEADER_BYTES.buffer.slice(0))
      await stalePromise
      await Promise.resolve()
    })
    expect(await stalePromise).toBeNull()
    expect(onPendingCheck).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()

    await act(async () => {
      fresh.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await freshPromise
      await Promise.resolve()
    })
    expect(await freshPromise).toBe(fresh.file)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(fresh.file)
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("resolves a refused check promise to null and reports the validation alert", async () => {
    const onPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const { fileInput, onSelect } = renderFields({ onPendingCheck })
    const refused = makeDeferredFile("fake.png")

    choose(fileInput, refused.file)
    const refusedPromise = lastPendingPromise(onPendingCheck)
    onPendingCheck.mockClear()

    await act(async () => {
      refused.resolveBuffer(INVALID_HEADER_BYTES.buffer.slice(0))
      await refusedPromise
      await Promise.resolve()
    })
    expect(await refusedPromise).toBeNull()
    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t("news:form.validation.imageFormats"))
    expect(onSelect).not.toHaveBeenCalled()
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("does not notify onPendingCheck again when cleared or unmounted checks settle", async () => {
    const onPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const { fileInput, onSelect, unmount } = renderFields({ onPendingCheck })

    const cleared = makeDeferredFile("cleared.png")
    choose(fileInput, cleared.file)
    const clearedPromise = lastPendingPromise(onPendingCheck)
    onPendingCheck.mockClear()

    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
    onPendingCheck.mockClear()

    await act(async () => {
      cleared.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await clearedPromise
      await Promise.resolve()
    })
    expect(await clearedPromise).toBeNull()
    expect(onPendingCheck).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()

    const unmounted = makeDeferredFile("unmounted.png")
    choose(fileInput, unmounted.file)
    const unmountedPromise = lastPendingPromise(onPendingCheck)
    onPendingCheck.mockClear()

    unmount()
    expect(onPendingCheck).toHaveBeenCalledExactlyOnceWith(null)
    onPendingCheck.mockClear()

    await act(async () => {
      unmounted.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await unmountedPromise
      await Promise.resolve()
    })
    expect(await unmountedPromise).toBeNull()
    expect(onPendingCheck).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("invalidates an earlier pending pick as well as the latest on Clear and unmount", async () => {
    const onPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const firstRender = renderFields({ onPendingCheck })
    const first = makeDeferredFile("first.png")
    const second = makeDeferredFile("second.png")

    choose(firstRender.fileInput, first.file)
    const firstPromise = lastPendingPromise(onPendingCheck)
    choose(firstRender.fileInput, second.file)
    const secondPromise = lastPendingPromise(onPendingCheck)

    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    await act(async () => {
      first.resolveBuffer(PNG_BYTES.buffer.slice(0))
      second.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await Promise.all([firstPromise, secondPromise])
      await Promise.resolve()
    })
    expect(await firstPromise).toBeNull()
    expect(await secondPromise).toBeNull()
    expect(firstRender.onSelect).not.toHaveBeenCalled()
    firstRender.unmount()

    onPendingCheck.mockClear()
    const secondRender = renderFields({ onPendingCheck })
    const third = makeDeferredFile("third.png")
    const fourth = makeDeferredFile("fourth.png")

    choose(secondRender.fileInput, third.file)
    const thirdPromise = lastPendingPromise(onPendingCheck)
    choose(secondRender.fileInput, fourth.file)
    const fourthPromise = lastPendingPromise(onPendingCheck)

    secondRender.unmount()
    await act(async () => {
      third.resolveBuffer(PNG_BYTES.buffer.slice(0))
      fourth.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await Promise.all([thirdPromise, fourthPromise])
      await Promise.resolve()
    })
    expect(await thirdPromise).toBeNull()
    expect(await fourthPromise).toBeNull()
    expect(secondRender.onSelect).not.toHaveBeenCalled()
  })

  it("ignores empty or null file lists without disturbing an existing refusal", async () => {
    const onPendingCheck = vi.fn<(pending: Promise<File | null> | null) => void>()
    const { fileInput, onSelect } = renderFields({ onPendingCheck })

    choose(fileInput, new File([INVALID_HEADER_BYTES], "bad.gif", { type: "image/gif" }))
    const initialPromise = lastPendingPromise(onPendingCheck)
    expect(await screen.findByRole("alert")).toHaveTextContent(
      i18n.t("news:form.validation.imageFormats")
    )
    await act(async () => {
      await initialPromise
      await Promise.resolve()
    })
    onPendingCheck.mockClear()
    onSelect.mockClear()

    fireEvent.change(fileInput, { target: { files: [] } })
    fireEvent.change(fileInput, { target: { files: null } })

    expect(onPendingCheck).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t("news:form.validation.imageFormats"))
    expect(fileInput.value).toBe("")
  })
})
