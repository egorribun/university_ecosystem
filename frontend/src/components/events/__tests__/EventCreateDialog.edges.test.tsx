import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { EventCreateDialog } from "@/components/events/EventCreateDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { deferred } from "@/tests/helpers/testHarness"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const INVALID_HEADER_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18])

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

function makeDeferredFile(name: string) {
  const pending = deferred<ArrayBuffer>()
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => pending.promise } as Blob)
  return { file, resolve: pending.resolve, promise: pending.promise }
}

function flushMicrotasks(turns = 12): Promise<void> {
  return turns <= 0 ? Promise.resolve() : Promise.resolve().then(() => flushMicrotasks(turns - 1))
}

describe("EventCreateDialog edges", () => {
  it("submits only once when two submit events fire before React commits the busy state", async () => {
    const submission = deferred<void>()
    const onClose = vi.fn()
    const onCreated = vi.fn(() => submission.promise)
    renderDialog({ onClose, onCreated })

    fillRequiredFields()
    const form = formOf(screen.getByRole("button", { name: "Create" }))

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    })

    expect(onCreated).toHaveBeenCalledTimes(1)

    await act(async () => {
      submission.resolve()
      await submission.promise
    })

    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("keeps the busy guard active when a stale submission settles during a new in-flight submit", async () => {
    const firstAttempt = deferred<void>()
    const secondAttempt = deferred<void>()
    const onClose = vi.fn()
    const onCreated = vi
      .fn()
      .mockImplementationOnce(() => firstAttempt.promise)
      .mockImplementationOnce(() => secondAttempt.promise)
    const { rerenderOpen } = renderDialog({ onClose, onCreated })

    fillRequiredFields()
    fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    expect(onCreated).toHaveBeenCalledTimes(1)

    rerenderOpen(false)
    rerenderOpen(true)
    const reopenedForm = formOf(screen.getByRole("button", { name: "Create" }))

    await act(async () => {
      // Queue the stale settlement and follow-up submit ahead of React's commit microtask
      // so the guard relies on submittingRef.current while isCreating is still false.
      firstAttempt.resolve()
      const thirdSubmit = firstAttempt.promise.then(() => {
        reopenedForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
      })
      reopenedForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
      await thirdSubmit
    })

    expect(onCreated).toHaveBeenCalledTimes(2)
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      secondAttempt.resolve()
      await secondAttempt.promise
    })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("clears the busy state and allows retrying after a refused pending image header check", async () => {
    const onClose = vi.fn()
    const onCreated = vi.fn().mockResolvedValue(undefined)
    renderDialog({ onClose, onCreated })

    fillRequiredFields()
    const refused = makeDeferredFile("fake.png")
    const createButton = screen.getByRole("button", { name: "Create" })
    fireEvent.change(fileInputIn(document.body), { target: { files: [refused.file] } })
    fireEvent.submit(formOf(createButton))

    expect(screen.getByRole("status")).toHaveTextContent("Saving…")
    expect(createButton).toHaveAttribute("aria-busy", "true")
    expect(onCreated).not.toHaveBeenCalled()

    await act(async () => {
      refused.resolve(INVALID_HEADER_BYTES.buffer.slice(0))
      await refused.promise
    })

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only .jpg, .jpeg, .png and .webp formats are supported."
    )
    expect(onCreated).not.toHaveBeenCalled()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(createButton).not.toHaveAttribute("aria-busy")
    expect(createButton).not.toHaveAttribute("aria-disabled")
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled()
    expect(screen.getByLabelText("Title (English)")).toBeEnabled()

    await act(async () => {
      fireEvent.click(createButton)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(onCreated.mock.calls[0]).toHaveLength(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("clears a pending image header check when Cancel closes the dialog before hiding", async () => {
    const onClose = vi.fn()
    const onCreated = vi.fn().mockResolvedValue(undefined)
    const { unmount } = renderDialog({ onClose, onCreated })
    const stale = makeDeferredFile("pending.png")

    try {
      fireEvent.change(fileInputIn(document.body), { target: { files: [stale.file] } })
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
      expect(onClose).toHaveBeenCalledTimes(1)

      fillRequiredFields()
      await act(async () => {
        fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(onCreated).toHaveBeenCalledTimes(1)
      expect(onCreated.mock.calls[0]).toHaveLength(1)
      expect(onClose).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
      stale.resolve(PNG_BYTES.buffer.slice(0))
    }
  })

  it("ignores a programmatic submit when required text is missing even if dates are valid", () => {
    const onClose = vi.fn()
    const onCreated = vi.fn()
    renderDialog({ onClose, onCreated })

    fireEvent.change(screen.getByLabelText("Location (English)"), {
      target: { value: "Main Hall" },
    })
    fireEvent.change(screen.getByLabelText("Start"), {
      target: { value: "2030-01-15T10:00" },
    })
    fireEvent.change(screen.getByLabelText("End"), {
      target: { value: "2030-01-15T11:00" },
    })

    const createButton = screen.getByRole("button", { name: "Create" })
    expect(createButton).toBeDisabled()

    fireEvent.submit(formOf(createButton))

    expect(onCreated).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("keeps the busy state active when a stale pending image check settles during a new in-flight submit", async () => {
    const secondAttempt = deferred<void>()
    const onClose = vi.fn()
    const onCreated = vi.fn(() => secondAttempt.promise)
    const { rerenderOpen } = renderDialog({ onClose, onCreated })

    fillRequiredFields()
    const stale = makeDeferredFile("stale.png")
    fireEvent.change(fileInputIn(document.body), { target: { files: [stale.file] } })
    fireEvent.submit(formOf(screen.getByRole("button", { name: "Create" })))
    expect(onCreated).not.toHaveBeenCalled()

    rerenderOpen(false)
    rerenderOpen(true)

    const reopenedCreateButton = screen.getByRole("button", { name: "Create" })
    fireEvent.submit(formOf(reopenedCreateButton))
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("status")).toHaveTextContent("Saving…")
    expect(reopenedCreateButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      stale.resolve(PNG_BYTES.buffer.slice(0))
      await stale.promise
      await flushMicrotasks()
    })

    expect(screen.getByRole("status")).toHaveTextContent("Saving…")
    expect(reopenedCreateButton).toHaveAttribute("aria-busy", "true")
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled()
    expect(screen.getByLabelText("Title (English)")).toBeDisabled()
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      secondAttempt.resolve()
      await secondAttempt.promise
    })

    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
