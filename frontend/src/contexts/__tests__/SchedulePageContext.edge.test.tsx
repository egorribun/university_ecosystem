import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { describe, expect, it } from "vitest"

import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

const wrapper = ({ children }: { children: ReactNode }) => (
  <SchedulePageProvider>{children}</SchedulePageProvider>
)

function createLesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: "lesson-1",
    weekday: "Monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Prof. Sokolov",
    room: "305",
    lesson_type: "lecture",
    ...overrides,
  }
}

describe("SchedulePageContext dialog sessions and transitions", () => {
  it("increments dialogSessionId monotonically on every open and close", () => {
    const { result } = renderHook(() => useSchedulePage(), { wrapper })
    const lesson = createLesson()

    expect(result.current.dialogSessionId).toBe(0)
    expect(result.current.isDialogSessionCurrent(0)).toBe(true)

    act(() => {
      result.current.openDialog("details", lesson)
    })

    expect(result.current.dialogSessionId).toBe(1)
    expect(result.current.isDialogSessionCurrent(0)).toBe(false)
    expect(result.current.isDialogSessionCurrent(1)).toBe(true)

    act(() => {
      result.current.openDialog("edit", lesson)
    })

    expect(result.current.dialogSessionId).toBe(2)
    expect(result.current.isDialogSessionCurrent(1)).toBe(false)
    expect(result.current.isDialogSessionCurrent(2)).toBe(true)

    act(() => {
      result.current.closeDialog()
    })

    expect(result.current.dialogSessionId).toBe(3)
    expect(result.current.isDialogSessionCurrent(2)).toBe(false)
    expect(result.current.isDialogSessionCurrent(3)).toBe(true)
  })

  it("invalidates a captured dialog session synchronously before re-render", () => {
    const { result } = renderHook(() => useSchedulePage(), { wrapper })
    const lesson = createLesson()

    act(() => {
      result.current.openDialog("edit", lesson)
    })

    const capturedSession = result.current.dialogSessionId
    let stillCurrentImmediatelyAfterClose = true

    act(() => {
      result.current.closeDialog()
      stillCurrentImmediatelyAfterClose = result.current.isDialogSessionCurrent(capturedSession)
    })

    expect(capturedSession).toBe(1)
    expect(stillCurrentImmediatelyAfterClose).toBe(false)
    expect(result.current.dialogSessionId).toBe(2)
    expect(result.current.isDialogSessionCurrent(2)).toBe(true)
  })

  it("preserves selectedLesson when openDialog is called without a lesson", () => {
    const { result } = renderHook(() => useSchedulePage(), { wrapper })
    const initialLesson = createLesson({ id: "lesson-a", subject: "Physics" })
    const replacementLesson = createLesson({ id: "lesson-b", subject: "Calculus" })

    act(() => {
      result.current.openDialog("details", initialLesson)
    })
    expect(result.current.selectedLesson).toEqual(initialLesson)

    act(() => {
      result.current.openDialog("edit")
    })
    expect(result.current.activeDialog).toBe("edit")
    expect(result.current.selectedLesson).toEqual(initialLesson)

    act(() => {
      result.current.openDialog("add", null)
    })
    expect(result.current.activeDialog).toBe("add")
    expect(result.current.selectedLesson).toEqual(initialLesson)

    act(() => {
      result.current.openDialog("details", replacementLesson)
    })
    expect(result.current.selectedLesson).toEqual(replacementLesson)

    act(() => {
      result.current.closeDialog()
    })
    expect(result.current.activeDialog).toBeNull()
    expect(result.current.selectedLesson).toBeNull()
  })

  it("keeps action callbacks referentially stable across state updates", () => {
    const { result } = renderHook(() => useSchedulePage(), { wrapper })
    const initialCallbacks = {
      isDialogSessionCurrent: result.current.isDialogSessionCurrent,
      openDialog: result.current.openDialog,
      closeDialog: result.current.closeDialog,
      showSnackbar: result.current.showSnackbar,
      hideSnackbar: result.current.hideSnackbar,
      setAddDay: result.current.setAddDay,
    }

    act(() => {
      result.current.openDialog("details", createLesson())
      result.current.showSnackbar("Saved", "success")
      result.current.setAddDay("Tuesday")
    })

    expect(result.current.isDialogSessionCurrent).toBe(initialCallbacks.isDialogSessionCurrent)
    expect(result.current.openDialog).toBe(initialCallbacks.openDialog)
    expect(result.current.closeDialog).toBe(initialCallbacks.closeDialog)
    expect(result.current.showSnackbar).toBe(initialCallbacks.showSnackbar)
    expect(result.current.hideSnackbar).toBe(initialCallbacks.hideSnackbar)
    expect(result.current.setAddDay).toBe(initialCallbacks.setAddDay)
  })

  it("coordinates dialog transitions and session invalidation across UI controls", () => {
    const lesson = createLesson({ id: "lesson-ui", subject: "Discrete Math" })

    function ScheduleControls() {
      const {
        activeDialog,
        dialogSessionId,
        selectedLesson,
        openDialog,
        closeDialog,
        isDialogSessionCurrent,
      } = useSchedulePage()

      return (
        <div>
          <output aria-label="Active dialog">{activeDialog ?? "none"}</output>
          <output aria-label="Dialog session">{String(dialogSessionId)}</output>
          <output aria-label="Selected subject">{selectedLesson?.subject ?? "none"}</output>
          <output aria-label="First session current">
            {isDialogSessionCurrent(1) ? "yes" : "no"}
          </output>
          <button type="button" onClick={() => openDialog("details", lesson)}>
            Open details
          </button>
          <button type="button" onClick={() => openDialog("edit")}>
            Switch to edit
          </button>
          <button type="button" onClick={() => closeDialog()}>
            Close dialog
          </button>
        </div>
      )
    }

    render(
      <SchedulePageProvider>
        <ScheduleControls />
      </SchedulePageProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Open details" }))
    expect(screen.getByLabelText("Active dialog")).toHaveTextContent("details")
    expect(screen.getByLabelText("Dialog session")).toHaveTextContent("1")
    expect(screen.getByLabelText("Selected subject")).toHaveTextContent("Discrete Math")
    expect(screen.getByLabelText("First session current")).toHaveTextContent("yes")

    fireEvent.click(screen.getByRole("button", { name: "Switch to edit" }))
    expect(screen.getByLabelText("Active dialog")).toHaveTextContent("edit")
    expect(screen.getByLabelText("Dialog session")).toHaveTextContent("2")
    expect(screen.getByLabelText("Selected subject")).toHaveTextContent("Discrete Math")
    expect(screen.getByLabelText("First session current")).toHaveTextContent("no")

    fireEvent.click(screen.getByRole("button", { name: "Close dialog" }))
    expect(screen.getByLabelText("Active dialog")).toHaveTextContent("none")
    expect(screen.getByLabelText("Dialog session")).toHaveTextContent("3")
    expect(screen.getByLabelText("Selected subject")).toHaveTextContent("none")
  })
})
