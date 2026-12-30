import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useLayoutEffect, useState, type ComponentProps } from "react"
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

import { EventEditDialog, type EventEditConflict } from "@/components/events/EventEditDialog"
import type { EventEditDraft } from "@/types/Event"
import type { EventFormDraft } from "@/utils/eventDraft"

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

const latest: EventFormDraft = {
  ...draft,
  title: "Новое",
  title_en: "Their title",
  version: "v2",
}

const makeConflict = (onSaveAnyway: EventEditConflict["onSaveAnyway"]): EventEditConflict => ({
  state: { status: "shown", latest },
  onShow: vi.fn(),
  onUseLatest: vi.fn(),
  onSaveAnyway,
})

const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })
const saveAnywayButton = () => screen.getByRole("button", { name: "editConflict.saveAnyway" })
const cancelButton = () => screen.getByRole("button", { name: "common:buttons.cancel" })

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

const StatefulDialog = ({
  open,
  onSave,
  onSelect,
  conflict,
  onImageProp,
  loading = false,
}: {
  open: boolean
  onSave: (signal: AbortSignal) => void
  onSelect: (file: File | null) => void
  conflict?: EventEditConflict
  onImageProp?: (file: File | null) => void
  loading?: boolean
}) => {
  const [newImage, setNewImage] = useState<File | null>(null)
  useLayoutEffect(() => {
    onImageProp?.(newImage)
  }, [newImage, onImageProp])
  return (
    <EventEditDialog
      {...createProps({
        open,
        onSave,
        loading,
        newImage,
        setNewImage: (file) => {
          onSelect(file)
          setNewImage(file)
        },
        conflict,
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

  it("blocks save anyway while an image header check is pending and refuses invalid bytes", async () => {
    const onSave = vi.fn()
    const onSelect = vi.fn()
    const onSaveAnyway = vi.fn()
    const conflict = makeConflict(onSaveAnyway)
    render(<StatefulDialog open onSave={onSave} onSelect={onSelect} conflict={conflict} />)

    const invalid = makeDeferredFile("invalid.png")
    fireEvent.change(getFileInput(), { target: { files: [invalid.file] } })
    fireEvent.click(saveAnywayButton())

    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(cancelButton()).toBeDisabled()

    await act(async () => {
      invalid.resolveBuffer(INVALID_HEADER_BYTES.buffer.slice(0))
    })

    const refusalAlert = await screen.findByText("news:form.validation.imageFormats")
    expect(refusalAlert).toHaveAttribute("role", "alert")
    expect(refusalAlert).toBeVisible()
    await waitFor(() => expect(cancelButton()).toBeEnabled())
    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("waits for the selected valid image prop before calling save anyway", async () => {
    const events: string[] = []
    let committedImage: File | null = null
    const imagesAtSaveAnyway: Array<File | null> = []
    const onImageProp = (file: File | null) => {
      committedImage = file
      if (file !== null) events.push("prop")
    }
    const onSave = vi.fn()
    const onSelect = vi.fn()
    onSelect.mockImplementation(() => {
      events.push("select")
    })
    const onSaveAnyway = vi.fn()
    onSaveAnyway.mockImplementation(() => {
      events.push("saveAnyway")
      imagesAtSaveAnyway.push(committedImage)
    })
    const conflict = makeConflict(onSaveAnyway)
    render(
      <StatefulDialog
        open
        onSave={onSave}
        onSelect={onSelect}
        conflict={conflict}
        onImageProp={onImageProp}
      />
    )

    const valid = makeDeferredFile("valid.png")
    fireEvent.change(getFileInput(), { target: { files: [valid.file] } })
    fireEvent.click(saveAnywayButton())

    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(cancelButton()).toBeDisabled()

    await act(async () => {
      valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })

    await waitFor(() =>
      expect(onSaveAnyway).toHaveBeenCalledExactlyOnceWith(latest, expect.any(AbortSignal))
    )
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(valid.file)
    expect(imagesAtSaveAnyway).toHaveLength(1)
    expect(imagesAtSaveAnyway[0]).toBe(valid.file)
    expect(events).toEqual(["select", "prop", "saveAnyway"])
    expect(onSave).not.toHaveBeenCalled()
  })

  it("does not call save anyway when the dialog closes before the image check resolves", async () => {
    const onSave = vi.fn()
    const onSelect = vi.fn()
    const onSaveAnyway = vi.fn()
    const conflict = makeConflict(onSaveAnyway)
    const view = render(
      <StatefulDialog open onSave={onSave} onSelect={onSelect} conflict={conflict} />
    )

    const valid = makeDeferredFile("closed.png")
    fireEvent.change(getFileInput(), { target: { files: [valid.file] } })
    fireEvent.click(saveAnywayButton())

    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(cancelButton()).toBeDisabled()

    view.rerender(
      <StatefulDialog open={false} onSave={onSave} onSelect={onSelect} conflict={conflict} />
    )

    await act(async () => {
      valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await flushMicrotasks()

    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("clears a queued save when closing and reopening after selection", async () => {
    const onSave = vi.fn()
    const onSelect = vi.fn()
    const ClosingOnSelectDialog = () => {
      const [open, setOpen] = useState(true)
      const [newImage, setNewImage] = useState<File | null>(null)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen dialog
          </button>
          <EventEditDialog
            {...createProps({
              open,
              onSave,
              newImage,
              setNewImage: (file) => {
                onSelect(file)
                setNewImage(file)
                setOpen(false)
              },
            })}
          />
        </>
      )
    }

    render(<ClosingOnSelectDialog />)

    const valid = makeDeferredFile("close-on-select.png")
    fireEvent.change(getFileInput(), { target: { files: [valid.file] } })
    fireEvent.submit(getForm())

    await act(async () => {
      valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(onSelect).toHaveBeenCalledExactlyOnceWith(valid.file)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Reopen dialog" }))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    await flushMicrotasks()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("does not abort the submit signal on unmount when no image is uploading", () => {
    let capturedSignal: AbortSignal | undefined
    const onSave = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal
    })
    const view = render(<EventEditDialog {...createProps({ imageLoading: false, onSave })} />)

    fireEvent.submit(getForm())

    expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal))
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    view.unmount()

    expect(capturedSignal?.aborted).toBe(false)
  })

  it("does not replay a completed queued save when submit eligibility toggles", async () => {
    const onSave = vi.fn()
    const onSelect = vi.fn()
    const view = render(<StatefulDialog open loading={false} onSave={onSave} onSelect={onSelect} />)

    const valid = makeDeferredFile("once.png")
    fireEvent.change(getFileInput(), { target: { files: [valid.file] } })
    fireEvent.submit(getForm())

    await act(async () => {
      valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal)))

    view.rerender(<StatefulDialog open loading onSave={onSave} onSelect={onSelect} />)
    view.rerender(<StatefulDialog open loading={false} onSave={onSave} onSelect={onSelect} />)
    await flushMicrotasks()

    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it("keeps a queued save anyway when the conflict clears before the check resolves", async () => {
    const onSave = vi.fn()
    const onSelect = vi.fn()
    const onSaveAnyway = vi.fn()
    const shownConflict = makeConflict(onSaveAnyway)
    const view = render(
      <StatefulDialog open onSave={onSave} onSelect={onSelect} conflict={shownConflict} />
    )

    const valid = makeDeferredFile("save-anyway-cleared.png")
    fireEvent.change(getFileInput(), { target: { files: [valid.file] } })
    fireEvent.click(saveAnywayButton())

    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(cancelButton()).toBeDisabled()

    const clearedConflict: EventEditConflict = { ...shownConflict, state: { status: "none" } }
    view.rerender(
      <StatefulDialog open onSave={onSave} onSelect={onSelect} conflict={clearedConflict} />
    )

    await act(async () => {
      valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })

    await waitFor(() =>
      expect(onSaveAnyway).toHaveBeenCalledExactlyOnceWith(latest, expect.any(AbortSignal))
    )
    expect(onSave).not.toHaveBeenCalled()
  })

  it("skips save anyway when a queued save becomes invalid before resolving", async () => {
    const initialDraft: EventEditDraft = { ...draft, title: "", title_en: "Workshop" }
    const onSave = vi.fn()
    const onSelect = vi.fn()
    const onSaveAnyway = vi.fn()
    const conflict: EventEditConflict = {
      ...makeConflict(onSaveAnyway),
      state: { status: "none" },
    }
    const DraftAndImageDialog = () => {
      const [currentDraft, setCurrentDraft] = useState(initialDraft)
      const [newImage, setNewImage] = useState<File | null>(null)
      return (
        <EventEditDialog
          {...createProps({
            draft: currentDraft,
            openedDraft: initialDraft,
            setDraft: setCurrentDraft,
            onSave,
            newImage,
            setNewImage: (file) => {
              onSelect(file)
              setNewImage(file)
            },
            conflict,
          })}
        />
      )
    }

    render(<DraftAndImageDialog />)

    const valid = makeDeferredFile("save-invalid-with-conflict.png")
    fireEvent.change(getFileInput(), { target: { files: [valid.file] } })
    fireEvent.submit(getForm())

    fireEvent.change(screen.getByLabelText("events:form.title_en"), { target: { value: "" } })
    expect(saveButton()).toBeDisabled()

    await act(async () => {
      valid.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })

    await waitFor(() => expect(cancelButton()).toBeEnabled())
    await flushMicrotasks()

    expect(onSelect).toHaveBeenCalledExactlyOnceWith(valid.file)
    expect(onSave).not.toHaveBeenCalled()
    expect(onSaveAnyway).not.toHaveBeenCalled()
  })
})
