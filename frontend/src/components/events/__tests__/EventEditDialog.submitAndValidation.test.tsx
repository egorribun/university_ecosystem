import { useState } from "react"
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { EventEditDialog, type EventEditConflict } from "@/components/events/EventEditDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { EventEditDraft } from "@/types/Event"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeDeferredImage(name: string) {
  let resolveBuffer!: (buffer: ArrayBuffer) => void
  const pending = new Promise<ArrayBuffer>((resolve) => {
    resolveBuffer = resolve
  })
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  const slice = Object.assign(new Blob([]), { arrayBuffer: () => pending })
  vi.spyOn(file, "slice").mockReturnValue(slice)
  return { file, pending, resolveBuffer }
}

function StatefulConflictDialog({
  initialDraft,
  conflict,
  onSave,
  loading = false,
}: {
  initialDraft: EventEditDraft
  conflict?: EventEditConflict
  onSave: (signal: AbortSignal) => void
  loading?: boolean
}) {
  const [currentDraft, setCurrentDraft] = useState(initialDraft)
  const [newImage, setNewImage] = useState<File | null>(null)
  return (
    <CampusTimezoneProvider timeZone="America/New_York">
      <EventEditDialog
        open
        onClose={vi.fn()}
        draft={currentDraft}
        openedDraft={initialDraft}
        setDraft={setCurrentDraft}
        onSave={onSave}
        loading={loading}
        imageLoading={false}
        newImage={newImage}
        setNewImage={setNewImage}
        previewUrl={null}
        conflict={conflict}
      />
    </CampusTimezoneProvider>
  )
}

const baseDraft: EventEditDraft = {
  id: "evt-1",
  title: "Workshop",
  title_en: "Workshop",
  description: "Session description",
  description_en: "Session description",
  event_type: "Seminar",
  event_type_en: "Seminar",
  location: "Main Building",
  location_en: "Main Building",
  starts_at: "2026-06-15T14:00",
  ends_at: "2026-06-15T16:00",
  speaker: "Dr. Example",
  image_url: "https://example.test/event.png",
}

function renderEditDialog(draftOverrides: Partial<EventEditDraft> = {}, onSave = vi.fn()) {
  const onClose = vi.fn()
  const setDraft = vi.fn()
  const setNewImage = vi.fn()
  const currentDraft = { ...baseDraft, ...draftOverrides }

  render(
    <CampusTimezoneProvider timeZone="America/New_York">
      <EventEditDialog
        open
        onClose={onClose}
        draft={currentDraft}
        openedDraft={currentDraft}
        setDraft={setDraft}
        onSave={onSave}
        loading={false}
        imageLoading={false}
        newImage={null}
        setNewImage={setNewImage}
        previewUrl={null}
      />
    </CampusTimezoneProvider>
  )

  return { onSave, onClose, setDraft, setNewImage }
}

describe("EventEditDialog submission and missing-date validation", () => {
  it("treats omitted starts_at as a deferred required error rather than malformed input", () => {
    renderEditDialog({ starts_at: undefined, ends_at: "2026-06-15T16:00" })

    const startInput = screen.getByLabelText("Start")
    expect(startInput).toHaveAttribute("aria-invalid", "false")
    expect(screen.queryByText("Enter a valid date and time")).not.toBeInTheDocument()

    fireEvent.blur(startInput)

    expect(startInput).toHaveAttribute("aria-invalid", "true")
    expect(startInput).toHaveAccessibleDescription("Start time is required")
  })

  it("treats omitted ends_at as a deferred required error rather than malformed input", () => {
    renderEditDialog({ starts_at: "2026-06-15T14:00", ends_at: undefined })

    const endInput = screen.getByLabelText("End")
    expect(endInput).toHaveAttribute("aria-invalid", "false")
    expect(screen.queryByText("Enter a valid date and time")).not.toBeInTheDocument()

    fireEvent.blur(endInput)

    expect(endInput).toHaveAttribute("aria-invalid", "true")
    expect(endInput).toHaveAccessibleDescription("End time is required")
  })

  it("prevents native form submission when saving", () => {
    const onSave = vi.fn()
    renderEditDialog({}, onSave)

    const form = screen.getByRole("button", { name: "Save" }).closest("form")
    if (!form) throw new Error("Expected Save button inside form")

    const submitEvent = createEvent.submit(form)
    fireEvent(form, submitEvent)

    expect(submitEvent.defaultPrevented).toBe(true)
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it("does not overwrite save after a pending image check if a required field is cleared", async () => {
    const initialDraft: EventEditDraft = { ...baseDraft, title: "", title_en: "Workshop" }
    const onSave = vi.fn()
    const onSaveAnyway = vi.fn()
    const conflict: EventEditConflict = {
      state: {
        status: "shown",
        latest: { ...initialDraft, version: "v2", image_url: "" },
      },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway,
    }
    render(
      <StatefulConflictDialog initialDraft={initialDraft} conflict={conflict} onSave={onSave} />
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected image file input")
    const titleInput = screen.getByLabelText("Title (English)")
    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    const deferred = makeDeferredImage("invalid-after-queue.png")

    fireEvent.change(fileInput, { target: { files: [deferred.file] } })
    fireEvent.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(titleInput).toBeDisabled()
    expect(cancelButton).toBeDisabled()

    fireEvent.change(titleInput, { target: { value: "" } })
    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await deferred.pending
    })

    await waitFor(() => expect(cancelButton).toBeEnabled())
    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("does not overwrite save after a pending image check if the conflict is cleared", async () => {
    const onSave = vi.fn()
    const onSaveAnyway = vi.fn()
    const shownConflict: EventEditConflict = {
      state: {
        status: "shown",
        latest: { ...baseDraft, version: "v2", image_url: "" },
      },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway,
    }
    const view = render(
      <StatefulConflictDialog initialDraft={baseDraft} conflict={shownConflict} onSave={onSave} />
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected image file input")
    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    const deferred = makeDeferredImage("cleared-conflict.png")

    fireEvent.change(fileInput, { target: { files: [deferred.file] } })
    fireEvent.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(cancelButton).toBeDisabled()

    view.rerender(
      <StatefulConflictDialog
        initialDraft={baseDraft}
        conflict={{ ...shownConflict, state: { status: "none" } }}
        onSave={onSave}
      />
    )
    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await deferred.pending
    })

    await waitFor(() => expect(cancelButton).toBeEnabled())
    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("does not overwrite save after a pending image check if a save starts running", async () => {
    const onSave = vi.fn()
    const onSaveAnyway = vi.fn()
    const conflict: EventEditConflict = {
      state: {
        status: "shown",
        latest: { ...baseDraft, version: "v2", image_url: "" },
      },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway,
    }
    const view = render(
      <StatefulConflictDialog initialDraft={baseDraft} conflict={conflict} onSave={onSave} />
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected image file input")
    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    const deferred = makeDeferredImage("saving-after-queue.png")

    fireEvent.change(fileInput, { target: { files: [deferred.file] } })
    fireEvent.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(cancelButton).toBeDisabled()

    view.rerender(
      <StatefulConflictDialog
        initialDraft={baseDraft}
        conflict={conflict}
        onSave={onSave}
        loading
      />
    )
    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await deferred.pending
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    view.rerender(
      <StatefulConflictDialog initialDraft={baseDraft} conflict={conflict} onSave={onSave} />
    )
    await waitFor(() => expect(cancelButton).toBeEnabled())
    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("does not dispatch overwrite save while discard confirmation is open", () => {
    const onSave = vi.fn()
    const onSaveAnyway = vi.fn()
    const conflict: EventEditConflict = {
      state: {
        status: "shown",
        latest: { ...baseDraft, version: "v2", image_url: "" },
      },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway,
    }
    render(<StatefulConflictDialog initialDraft={baseDraft} conflict={conflict} onSave={onSave} />)

    const saveAnywayButton = screen.getByRole("button", { name: "Save my changes anyway" })
    fireEvent.change(screen.getByLabelText("Speaker"), { target: { value: "Dr. Updated" } })
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    fireEvent.click(saveAnywayButton)

    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("does not overwrite save if the conflict prop is removed before the check ends", async () => {
    const onSave = vi.fn()
    const onSaveAnyway = vi.fn()
    const shownConflict: EventEditConflict = {
      state: {
        status: "shown",
        latest: { ...baseDraft, version: "v2", image_url: "" },
      },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway,
    }
    const view = render(
      <StatefulConflictDialog initialDraft={baseDraft} conflict={shownConflict} onSave={onSave} />
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected image file input")
    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    const deferred = makeDeferredImage("removed-conflict.png")

    fireEvent.change(fileInput, { target: { files: [deferred.file] } })
    fireEvent.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(cancelButton).toBeDisabled()

    view.rerender(<StatefulConflictDialog initialDraft={baseDraft} onSave={onSave} />)
    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await deferred.pending
    })

    await waitFor(() => expect(cancelButton).toBeEnabled())
    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("does not overwrite save if the conflict latest changes before the check ends", async () => {
    const onSave = vi.fn()
    const onSaveAnyway = vi.fn()
    const shownConflict: EventEditConflict = {
      state: {
        status: "shown",
        latest: { ...baseDraft, version: "v2", image_url: "" },
      },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway,
    }
    const nextConflict: EventEditConflict = {
      ...shownConflict,
      state: {
        status: "shown",
        latest: { ...baseDraft, version: "v3", image_url: "" },
      },
    }
    const view = render(
      <StatefulConflictDialog initialDraft={baseDraft} conflict={shownConflict} onSave={onSave} />
    )

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected image file input")
    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    const deferred = makeDeferredImage("replaced-conflict.png")

    fireEvent.change(fileInput, { target: { files: [deferred.file] } })
    fireEvent.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(cancelButton).toBeDisabled()

    view.rerender(
      <StatefulConflictDialog initialDraft={baseDraft} conflict={nextConflict} onSave={onSave} />
    )
    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await deferred.pending
    })

    await waitFor(() => expect(cancelButton).toBeEnabled())
    expect(onSaveAnyway).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("overwrites save once a pending image check resolves while valid and shown", async () => {
    const onSave = vi.fn()
    const onSaveAnyway = vi.fn()
    const latest = { ...baseDraft, version: "v2", image_url: "" }
    const conflict: EventEditConflict = {
      state: { status: "shown", latest },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway,
    }
    render(<StatefulConflictDialog initialDraft={baseDraft} conflict={conflict} onSave={onSave} />)

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Expected image file input")
    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    const deferred = makeDeferredImage("valid-overwrite.png")

    fireEvent.change(fileInput, { target: { files: [deferred.file] } })
    fireEvent.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(cancelButton).toBeDisabled()
    expect(onSaveAnyway).not.toHaveBeenCalled()

    await act(async () => {
      deferred.resolveBuffer(PNG_BYTES.buffer.slice(0))
      await deferred.pending
    })

    await waitFor(() => expect(onSaveAnyway).toHaveBeenCalledTimes(1))
    expect(onSaveAnyway).toHaveBeenCalledWith(latest, expect.any(AbortSignal))
    expect(onSave).not.toHaveBeenCalled()
    await waitFor(() => expect(cancelButton).toBeEnabled())
  })
})
