import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { EventCreateDialog, EventImageAttachError } from "@/components/events/EventCreateDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { deferred } from "@/tests/helpers/testHarness"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

type DialogProps = {
  open?: boolean
  onClose?: () => void
  onCreated?: (data: unknown, options?: unknown) => void | Promise<void>
}

function renderDialog({ open = true, onClose = vi.fn(), onCreated = vi.fn() }: DialogProps = {}) {
  const ui = (nextOpen: boolean) => (
    <CampusTimezoneProvider timeZone="America/New_York">
      <EventCreateDialog open={nextOpen} onClose={onClose} onCreated={onCreated} language="en" />
    </CampusTimezoneProvider>
  )
  const view = render(ui(open))
  return {
    ...view,
    onClose,
    onCreated,
    rerenderOpen: (nextOpen: boolean) => view.rerender(ui(nextOpen)),
  }
}

function fillRequiredFields() {
  fireEvent.change(screen.getByLabelText("Title (English)"), {
    target: { value: "Autumn Symposium" },
  })
  fireEvent.change(screen.getByLabelText("Location (English)"), {
    target: { value: "Main Hall" },
  })
  fireEvent.change(screen.getByLabelText("Start"), {
    target: { value: "2030-01-15T10:00" },
  })
  fireEvent.change(screen.getByLabelText("End"), {
    target: { value: "2030-01-15T11:00" },
  })
}

function formOf(control: HTMLElement): HTMLFormElement {
  const form = control.closest("form")
  if (!form) throw new Error("Expected control inside the event creation form")
  return form
}

function fileInputIn(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("Expected file input in the event creation form")
  return input
}

describe("EventCreateDialog lifecycle and helpers", () => {
  it("constructs EventImageAttachError with default message, eventId, and preserved cause", () => {
    const cause = new Error("upload timed out")
    const error = new EventImageAttachError("evt-42", cause)

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("EventImageAttachError")
    expect(error.eventId).toBe("evt-42")
    expect(error.message).toBe("Event image upload failed")
    expect(error.cause).toBe(cause)
  })

  it("moves focus to the Create button after creation failure when focus was elsewhere", async () => {
    const submission = deferred<void>()
    const onCreated = vi.fn(() => submission.promise)
    renderDialog({ onCreated })

    fillRequiredFields()
    const titleInput = screen.getByLabelText("Title (English)")
    const createButton = screen.getByRole("button", { name: "Create" })
    act(() => {
      titleInput.focus()
    })
    expect(createButton).not.toHaveFocus()

    fireEvent.submit(formOf(createButton))
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(createButton).not.toHaveFocus()

    const settled = submission.promise.catch(() => undefined)
    await act(async () => {
      submission.reject(new Error("server unavailable"))
      await settled
    })

    expect(screen.getByRole("alert")).toHaveTextContent("An error occurred")
    expect(createButton).toHaveFocus()
  })

  it("moves focus to Create after image-attach failure and does not steal focus when cleared", async () => {
    const submission = deferred<void>()
    const onCreated = vi.fn(() => submission.promise)
    renderDialog({ onCreated })

    fillRequiredFields()
    const input = fileInputIn(document.body)
    fireEvent.change(input, {
      target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
    })
    await screen.findByAltText("Event image preview")

    const titleInput = screen.getByLabelText("Title (English)")
    const createButton = screen.getByRole("button", { name: "Create" })
    act(() => {
      titleInput.focus()
    })
    expect(createButton).not.toHaveFocus()

    fireEvent.submit(formOf(createButton))
    expect(createButton).not.toHaveFocus()

    const settled = submission.promise.catch(() => undefined)
    await act(async () => {
      submission.reject(new EventImageAttachError("evt-7"))
      await settled
    })

    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't upload the file")
    expect(createButton).toHaveFocus()

    const cancelButton = screen.getByRole("button", { name: "Cancel" })
    act(() => {
      cancelButton.focus()
    })
    expect(cancelButton).toHaveFocus()
    expect(createButton).not.toHaveFocus()

    fireEvent.change(fileInputIn(document.body), {
      target: { files: [new File([PNG_BYTES], "second.png", { type: "image/png" })] },
    })

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    expect(cancelButton).toHaveFocus()
    expect(createButton).not.toHaveFocus()
  })

  it("ignores a late submission failure after batched submit and cancel discard the draft", async () => {
    const submission = deferred<void>()
    const onClose = vi.fn()
    const onCreated = vi.fn(() => submission.promise)
    renderDialog({ onClose, onCreated })

    fillRequiredFields()
    const form = formOf(screen.getByRole("button", { name: "Create" }))
    const cancelButton = screen.getByRole("button", { name: "Cancel" })

    act(() => {
      fireEvent.submit(form)
      fireEvent.click(cancelButton)
    })

    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("dialog", { name: "Discard your changes?" })).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    const settled = submission.promise.catch(() => undefined)
    await act(async () => {
      submission.reject(new Error("late failure"))
      await settled
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("resets error flags, busy state, and createdEventId cleanly on discard", async () => {
    const pending = deferred<void>()
    const onClose = vi.fn()
    const onCreated = vi
      .fn()
      .mockRejectedValueOnce(new Error("server unavailable"))
      .mockRejectedValueOnce(new EventImageAttachError("evt-stale"))
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(undefined)
    renderDialog({ onClose, onCreated })

    // 1. Trigger creationFailed, then discard and confirm the error banner clears.
    fillRequiredFields()
    await act(async () => {
      fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    })
    expect(screen.getByRole("alert")).toHaveTextContent("An error occurred")

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    // 2. Trigger imageUploadFailed + createdEventId, then discard and confirm both clear.
    fillRequiredFields()
    fireEvent.change(fileInputIn(document.body), {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await screen.findByAltText("Event image preview")

    await act(async () => {
      fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    })
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't upload the file")
    expect(screen.getByLabelText("Title (English)")).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(screen.getByLabelText("Title (English)")).toBeEnabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    // 3. Trigger in-flight busy state alongside discard confirmation, then discard and confirm busy clears.
    fillRequiredFields()
    act(() => {
      fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    })
    expect(onCreated).toHaveBeenCalledTimes(3)
    expect(screen.getByRole("dialog", { name: "Discard your changes?" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
    expect(onClose).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByLabelText("Title (English)")).toBeEnabled()

    // 4. Subsequent submit sends no stale createdEventId.
    fillRequiredFields()
    await act(async () => {
      fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    })
    expect(onCreated).toHaveBeenCalledTimes(4)
    expect(onCreated.mock.calls[3]).toHaveLength(1)
  })

  it("prevents default native form submission", () => {
    renderDialog()
    const form = formOf(screen.getByRole("button", { name: "Create" }))
    const submitEvent = createEvent.submit(form)

    fireEvent(form, submitEvent)

    expect(submitEvent.defaultPrevented).toBe(true)
  })

  it("invalidates stale submit generations monotonically across hide, reopen, and retries", async () => {
    const firstAttempt = deferred<void>()
    const thirdAttempt = deferred<void>()
    const onClose = vi.fn()
    const onCreated = vi
      .fn()
      .mockImplementationOnce(() => firstAttempt.promise)
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockImplementationOnce(() => thirdAttempt.promise)

    const { rerenderOpen } = renderDialog({ onClose, onCreated })
    fillRequiredFields()

    // Attempt 1 stays pending while parent hides and reopens the dialog.
    fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    expect(onCreated).toHaveBeenCalledTimes(1)

    rerenderOpen(false)
    rerenderOpen(true)

    // Attempt 2 fails transiently so attempt 3 can be started.
    await act(async () => {
      fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    })
    expect(onCreated).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("alert")).toHaveTextContent("An error occurred")

    // Attempt 3 is now in flight; resolving stale attempt 1 must be ignored.
    fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    expect(onCreated).toHaveBeenCalledTimes(3)
    expect(screen.getByRole("status")).toHaveTextContent("Saving…")

    await act(async () => {
      firstAttempt.resolve()
      await firstAttempt.promise
    })

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent("Saving…")

    await act(async () => {
      thirdAttempt.resolve()
      await thirdAttempt.promise
    })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("describes the discard-confirmation dialog using its confirmation message", () => {
    renderDialog()
    fireEvent.change(screen.getByLabelText("Title (English)"), {
      target: { value: "Unsaved draft" },
    })

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

    const dialog = screen.getByRole("dialog", { name: "Discard your changes?" })
    expect(dialog).toHaveAccessibleDescription(
      "You have unsaved changes. Do you want to discard them?"
    )
  })

  it("announces the saving status region only while creation is in flight", async () => {
    const submission = deferred<void>()
    const onClose = vi.fn()
    const onCreated = vi.fn(() => submission.promise)
    renderDialog({ onClose, onCreated })

    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    fillRequiredFields()
    fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))

    expect(screen.getByRole("status")).toHaveTextContent("Saving…")

    await act(async () => {
      submission.resolve()
      await submission.promise
    })

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("drops a late image check when close is requested while the parent keeps the dialog open", async () => {
    const buffer = deferred<ArrayBuffer>()
    const file = new File([PNG_BYTES], "late-after-close.png", { type: "image/png" })
    vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => buffer.promise } as Blob)
    const onClose = vi.fn()
    renderDialog({ onClose })

    fireEvent.change(fileInputIn(document.body), { target: { files: [file] } })
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    await act(async () => {
      buffer.resolve(PNG_BYTES.buffer.slice(0))
      await buffer.promise
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.queryByAltText("Event image preview")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Upload image" })).toBeInTheDocument()
  })
})
