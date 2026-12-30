import { act, render, renderHook, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

type FocusTrapModule = typeof import("focus-trap")

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<FocusTrapModule>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      }),
  }
})
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"

type Props = {
  open: boolean
  dirty: boolean
  saving?: boolean
  onCloseWhileSaving?: () => void
  onClose: () => void
}

function Form(props: Props) {
  const { requestClose, confirmation } = useDiscardConfirmation(props)
  return (
    <>
      <button type="button" onClick={requestClose}>
        close the form
      </button>
      {confirmation}
    </>
  )
}

const question = () => screen.queryByRole("alertdialog")
const close = () => screen.getByRole("button", { name: "close the form" })

async function askAbout(onClose = vi.fn()) {
  const user = userEvent.setup()
  const view = render(<Form open dirty onClose={onClose} />)
  await user.click(close())
  return { user, onClose, view }
}

describe("useDiscardConfirmation", () => {
  it("closes an untouched form at once, without a question", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<Form open dirty={false} onClose={onClose} />)

    await user.click(close())

    expect(onClose).toHaveBeenCalledOnce()
    expect(question()).not.toBeInTheDocument()
  })

  it("ignores a close request while a save runs, changed or not", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const view = render(<Form open dirty={false} saving onClose={onClose} />)

    await user.click(close())
    view.rerender(<Form open dirty saving onClose={onClose} />)
    await user.click(close())

    expect(onClose).not.toHaveBeenCalled()
    expect(question()).not.toBeInTheDocument()
  })

  it("tells the owner that a close was asked for while saving", async () => {
    const user = userEvent.setup()
    const onCloseWhileSaving = vi.fn()
    render(<Form open dirty saving onCloseWhileSaving={onCloseWhileSaving} onClose={vi.fn()} />)

    await user.click(close())

    expect(onCloseWhileSaving).toHaveBeenCalledOnce()
  })

  it("asks before closing a changed form, with the shared texts", async () => {
    const { onClose } = await askAbout()

    expect(onClose).not.toHaveBeenCalled()
    const dialog = screen.getByRole("alertdialog", {
      name: "common:dialogs.unsavedChanges.title",
    })
    expect(dialog).toHaveAccessibleDescription("common:dialogs.unsavedChanges.description")
    expect(screen.getByRole("button", { name: "common:buttons.keepEditing" })).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "common:buttons.discardChanges" })
    ).toBeInTheDocument()
  })

  it("returns to the form on Keep editing, where the focus was", async () => {
    const { user, onClose } = await askAbout()

    await user.click(screen.getByRole("button", { name: "common:buttons.keepEditing" }))

    expect(question()).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(close()).toHaveFocus())
  })

  it("closes the form once the changes are discarded", async () => {
    const { user, onClose } = await askAbout()

    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))

    expect(question()).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("closes only the question on Escape", async () => {
    const { user, onClose } = await askAbout()

    await user.keyboard("{Escape}")

    expect(question()).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("takes a second close request as keep editing", () => {
    const onClose = vi.fn()
    const { result } = renderHook(() =>
      useDiscardConfirmation({ open: true, dirty: true, onClose })
    )

    act(() => result.current.requestClose())
    expect(result.current.confirmation.props.open).toBe(true)
    act(() => result.current.requestClose())

    expect(result.current.confirmation.props.open).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("drops the question with a form closed from outside", async () => {
    const { onClose, view } = await askAbout()

    view.rerender(<Form open={false} dirty onClose={onClose} />)
    expect(question()).not.toBeInTheDocument()

    view.rerender(<Form open dirty onClose={onClose} />)
    expect(question()).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("ignores a second confirm from an exiting dialog so reopening stays open", () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const { result, rerender } = renderHook(
      ({ open, onClose }) => useDiscardConfirmation({ open, dirty: true, onClose }),
      { initialProps: { open: true, onClose: firstClose } }
    )

    act(() => result.current.requestClose())
    expect(result.current.confirmation.props.open).toBe(true)
    const staleConfirm = result.current.confirmation.props.onConfirm

    act(() => staleConfirm())
    expect(firstClose).toHaveBeenCalledOnce()
    expect(result.current.confirmation.props.open).toBe(false)

    rerender({ open: false, onClose: firstClose })
    act(() => staleConfirm())

    rerender({ open: true, onClose: secondClose })
    expect(secondClose).not.toHaveBeenCalled()
  })

  it("dismisses the question and ignores a stale confirm once a save starts", async () => {
    const onClose = vi.fn()
    const { result, rerender } = renderHook(
      ({ open, saving }: { open: boolean; saving: boolean }) =>
        useDiscardConfirmation({ open, dirty: true, saving, onClose }),
      { initialProps: { open: true, saving: false } }
    )

    act(() => result.current.requestClose())
    expect(result.current.confirmation.props.open).toBe(true)
    const staleConfirm = result.current.confirmation.props.onConfirm

    rerender({ open: true, saving: true })
    expect(result.current.confirmation.props.open).toBe(false)

    act(() => staleConfirm())
    expect(onClose).not.toHaveBeenCalled()
  })

  it("cancels a pending discard if saving starts before the discard effect runs", () => {
    const onClose = vi.fn()
    const { result, rerender } = renderHook(
      ({ open, saving }: { open: boolean; saving: boolean }) =>
        useDiscardConfirmation({ open, dirty: true, saving, onClose }),
      { initialProps: { open: true, saving: false } }
    )

    act(() => result.current.requestClose())
    expect(result.current.confirmation.props.open).toBe(true)
    const confirmDiscard = result.current.confirmation.props.onConfirm

    act(() => {
      confirmDiscard()
      rerender({ open: true, saving: true })
    })
    expect(onClose).not.toHaveBeenCalled()

    rerender({ open: true, saving: false })
    expect(onClose).not.toHaveBeenCalled()
  })
})
