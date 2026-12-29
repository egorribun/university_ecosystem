import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useState, type ComponentProps } from "react"
import { flushSync } from "react-dom"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "America/New_York",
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

const createProps = (overrides: Partial<ComponentProps<typeof EventEditDialog>> = {}) => ({
  open: true,
  onClose: vi.fn(),
  draft,
  openedDraft: draft,
  setDraft: vi.fn(),
  onSave: vi.fn(),
  loading: false,
  imageLoading: false,
  newImage: null,
  setNewImage: vi.fn(),
  previewUrl: null,
  ...overrides,
})

const makeDeferredFile = (name: string) => {
  let resolveBuffer!: (buffer: ArrayBuffer) => void
  const pending = new Promise<ArrayBuffer>((resolve) => {
    resolveBuffer = resolve
  })
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob)
  return { file, resolveBuffer }
}

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })

const getFileInput = (): HTMLInputElement => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected image file input inside dialog")
  return input
}

const getForm = (): HTMLFormElement => {
  const form = saveButton().closest("form")
  if (!form) throw new Error("Expected Save button inside form")
  return form
}

const ClosingOnSelectWrapper = ({
  onSave,
  onSelect,
}: {
  onSave: (signal: AbortSignal) => void
  onSelect: (file: File | null) => void
}) => {
  const [open, setOpen] = useState(true)
  const [newImage, setNewImage] = useState<File | null>(null)
  return (
    <EventEditDialog
      {...createProps({
        open,
        onSave,
        newImage,
        setNewImage: (file) => {
          onSelect(file)
          flushSync(() => {
            setOpen(false)
          })
          flushSync(() => {
            setNewImage(file)
            setOpen(true)
          })
        },
      })}
    />
  )
}

describe("EventEditDialog edge cases", () => {
  it("resets an in-flight submit lock when the dialog closes before reopening", async () => {
    const onSave = vi.fn()
    const props = createProps({ onSave })
    const view = render(<EventEditDialog {...props} />)

    const closed = makeDeferredFile("closed.png")
    fireEvent.change(getFileInput(), { target: { files: [closed.file] } })
    fireEvent.submit(getForm())
    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<EventEditDialog {...props} open={false} />)
    view.rerender(<EventEditDialog {...props} open />)

    fireEvent.submit(getForm())
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith(expect.any(AbortSignal))

    await act(async () => {
      closed.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await flushMicrotasks()
    expect(onSave).toHaveBeenCalledOnce()
  })

  it("does not save while closed or replay a deferred save when reopened", async () => {
    const onSave = vi.fn()
    const captured: { file: File | null } = { file: null }
    const setNewImage = vi.fn((file: File | null) => {
      captured.file = file
    })
    const props = createProps({ onSave, setNewImage, newImage: null })
    const view = render(<EventEditDialog {...props} />)

    const deferred = makeDeferredFile("deferred.png")
    fireEvent.change(getFileInput(), { target: { files: [deferred.file] } })
    fireEvent.submit(getForm())

    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(setNewImage).toHaveBeenCalledWith(deferred.file))
    await flushMicrotasks()

    expect(captured.file).toBe(deferred.file)
    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<EventEditDialog {...props} open={false} newImage={captured.file} />)
    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<EventEditDialog {...props} open newImage={captured.file} />)
    expect(onSave).not.toHaveBeenCalled()
  })

  it("waits for matching newImage and does not re-save when onSave changes", async () => {
    const onSave = vi.fn()
    const captured: { file: File | null } = { file: null }
    const setNewImage = vi.fn((file: File | null) => {
      captured.file = file
    })
    const props = createProps({ onSave, setNewImage, newImage: null })
    const view = render(<EventEditDialog {...props} />)

    const deferred = makeDeferredFile("deferred.png")
    const otherFile = new File([PNG_BYTES], "other.png", { type: "image/png" })
    fireEvent.change(getFileInput(), { target: { files: [deferred.file] } })
    fireEvent.submit(getForm())

    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(setNewImage).toHaveBeenCalledWith(deferred.file))
    await flushMicrotasks()

    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<EventEditDialog {...props} newImage={otherFile} />)
    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<EventEditDialog {...props} newImage={captured.file} />)
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith(expect.any(AbortSignal))

    const nextOnSave = vi.fn()
    view.rerender(<EventEditDialog {...props} onSave={nextOnSave} newImage={captured.file} />)
    expect(nextOnSave).not.toHaveBeenCalled()
    expect(onSave).toHaveBeenCalledOnce()
  })

  it("keeps the submit lock active until the checked image arrives as newImage", async () => {
    const onSave = vi.fn()
    const captured: { file: File | null } = { file: null }
    const setNewImage = vi.fn((file: File | null) => {
      captured.file = file
    })
    const props = createProps({ onSave, setNewImage, newImage: null })
    const view = render(<EventEditDialog {...props} />)

    const deferred = makeDeferredFile("locked.png")
    fireEvent.change(getFileInput(), { target: { files: [deferred.file] } })
    fireEvent.submit(getForm())

    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(setNewImage).toHaveBeenCalledWith(deferred.file))
    await flushMicrotasks()

    fireEvent.submit(getForm())
    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<EventEditDialog {...props} newImage={captured.file} />)
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith(expect.any(AbortSignal))
  })

  it("does not let a stale image check clear the submit lock for a reopened session", async () => {
    const onSave = vi.fn()
    const captured: { file: File | null } = { file: null }
    const setNewImage = vi.fn((file: File | null) => {
      captured.file = file
    })
    const props = createProps({ onSave, setNewImage, newImage: null })
    const view = render(<EventEditDialog {...props} />)

    const first = makeDeferredFile("first.png")
    fireEvent.change(getFileInput(), { target: { files: [first.file] } })
    fireEvent.submit(getForm())

    view.rerender(<EventEditDialog {...props} open={false} />)
    view.rerender(<EventEditDialog {...props} open />)

    const second = makeDeferredFile("second.png")
    fireEvent.change(getFileInput(), { target: { files: [second.file] } })
    fireEvent.submit(getForm())

    await act(async () => {
      first.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await flushMicrotasks()
    expect(setNewImage).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()

    await act(async () => {
      second.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(setNewImage).toHaveBeenCalledWith(second.file))
    await flushMicrotasks()

    fireEvent.submit(getForm())
    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<EventEditDialog {...props} open newImage={captured.file} />)
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith(expect.any(AbortSignal))
  })

  it("ignores a checked image when the dialog closes and reopens during selection", async () => {
    const onSave = vi.fn()
    const onSelect = vi.fn()
    render(<ClosingOnSelectWrapper onSave={onSave} onSelect={onSelect} />)

    const deferred = makeDeferredFile("reopened.png")
    fireEvent.change(getFileInput(), { target: { files: [deferred.file] } })
    fireEvent.submit(getForm())

    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await flushMicrotasks()

    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect).toHaveBeenCalledWith(deferred.file)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.submit(getForm())
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith(expect.any(AbortSignal))
  })
})
