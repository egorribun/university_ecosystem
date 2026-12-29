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
const INVALID_HEADER_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18])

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

const StatefulDialog = ({
  open,
  onSave,
  onSelect,
}: {
  open: boolean
  onSave: (signal: AbortSignal) => void
  onSelect: (file: File | null) => void
}) => {
  const [newImage, setNewImage] = useState<File | null>(null)
  return (
    <EventEditDialog
      {...createProps({
        open,
        onSave,
        newImage,
        setNewImage: (file) => {
          onSelect(file)
          setNewImage(file)
        },
      })}
    />
  )
}

describe("EventEditDialog edge cases", () => {
  it("does not let a stale image check clear the submit lock for a reopened session", async () => {
    const onSave = vi.fn()
    const onSelect = vi.fn()
    const view = render(<StatefulDialog open onSave={onSave} onSelect={onSelect} />)

    const first = makeDeferredFile("first.png")
    fireEvent.change(getFileInput(), { target: { files: [first.file] } })
    fireEvent.submit(getForm())

    view.rerender(<StatefulDialog open={false} onSave={onSave} onSelect={onSelect} />)
    view.rerender(<StatefulDialog open onSave={onSave} onSelect={onSelect} />)

    const second = makeDeferredFile("second.png")
    fireEvent.change(getFileInput(), { target: { files: [second.file] } })
    fireEvent.submit(getForm())

    const cancelButton = screen.getByRole("button", { name: "common:buttons.cancel" })
    expect(cancelButton).toBeDisabled()
    expect(onSave).not.toHaveBeenCalled()

    await act(async () => {
      first.resolveBuffer(INVALID_HEADER_BYTES.buffer.slice(0))
    })
    await flushMicrotasks()

    expect(onSelect).not.toHaveBeenCalled()
    expect(cancelButton).toBeDisabled()
    fireEvent.submit(getForm())
    expect(onSave).not.toHaveBeenCalled()

    await act(async () => {
      second.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal)))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(second.file)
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
