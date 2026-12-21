import { renderHook, act } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"

vi.mock("@/components/schedule/scheduleUtils", () => ({
  // Only the Lesson type is used, which is a TS type — no runtime mock needed
}))

import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

const wrapper = ({ children }: { children: ReactNode }) => (
  <SchedulePageProvider>{children}</SchedulePageProvider>
)

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

const makeFakeLesson = (overrides: Record<string, unknown> = {}) => ({
  id: "lesson-1",
  weekday: "Monday",
  parity: "both" as const,
  start_time: "09:00",
  end_time: "10:30",
  subject: "Math",
  teacher: "Dr. Smith",
  room: "101",
  lesson_type: "lecture",
  ...overrides,
})

describe("SchedulePageContext", () => {
  describe("useSchedulePage hook", () => {
    it("throws when used outside SchedulePageProvider", () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

      expect(() => {
        renderHook(() => useSchedulePage())
      }).toThrow(/useSchedulePage must be used within a SchedulePageProvider/)

      errorSpy.mockRestore()
    })

    it("returns expected shape inside SchedulePageProvider", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      expect(result.current).toMatchObject({
        activeDialog: null,
        selectedLesson: null,
        openDialog: expect.any(Function),
        closeDialog: expect.any(Function),
        snackbarMessage: null,
        snackbarSeverity: "success",
        showSnackbar: expect.any(Function),
        hideSnackbar: expect.any(Function),
        addDay: null,
        setAddDay: expect.any(Function),
      })
    })
  })

  describe("dialog state", () => {
    it("openDialog sets activeDialog and selectedLesson", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })
      const lesson = makeFakeLesson()

      act(() => {
        result.current.openDialog("details", lesson)
      })

      expect(result.current.activeDialog).toBe("details")
      expect(result.current.selectedLesson).toEqual(lesson)
    })

    it("openDialog without lesson keeps selectedLesson null", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.openDialog("add")
      })

      expect(result.current.activeDialog).toBe("add")
      expect(result.current.selectedLesson).toBeNull()
    })

    it("openDialog with 'edit' type sets correct dialog", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })
      const lesson = makeFakeLesson({ id: "lesson-2" })

      act(() => {
        result.current.openDialog("edit", lesson)
      })

      expect(result.current.activeDialog).toBe("edit")
      expect(result.current.selectedLesson).toEqual(lesson)
    })

    it("openDialog with null type sets activeDialog to null", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.openDialog("details", makeFakeLesson())
      })

      act(() => {
        result.current.openDialog(null)
      })

      expect(result.current.activeDialog).toBeNull()
    })

    it("closeDialog resets all state (activeDialog, selectedLesson, addDay)", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.openDialog("details", makeFakeLesson())
        result.current.setAddDay("Monday")
      })

      expect(result.current.activeDialog).toBe("details")
      expect(result.current.addDay).toBe("Monday")

      act(() => {
        result.current.closeDialog()
      })

      expect(result.current.activeDialog).toBeNull()
      expect(result.current.selectedLesson).toBeNull()
      expect(result.current.addDay).toBeNull()
    })

    it("keeps the lesson selection when another dialog opens without a lesson", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })
      const lesson = makeFakeLesson()

      act(() => {
        result.current.openDialog("details", lesson)
      })
      act(() => {
        result.current.openDialog("add")
      })

      expect(result.current.activeDialog).toBe("add")
      expect(result.current.selectedLesson).toEqual(lesson)

      act(() => {
        result.current.openDialog(null)
      })

      expect(result.current.activeDialog).toBeNull()
      expect(result.current.selectedLesson).toEqual(lesson)
    })
  })

  describe("dialog sessions", () => {
    it("moves to a newer session each time a dialog opens", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })
      const initial = result.current.dialogSessionId
      expect(result.current.isDialogSessionCurrent(initial)).toBe(true)

      act(() => {
        result.current.openDialog("details", makeFakeLesson())
      })
      const first = result.current.dialogSessionId
      expect(first).toBeGreaterThan(initial)
      expect(result.current.isDialogSessionCurrent(first)).toBe(true)
      expect(result.current.isDialogSessionCurrent(initial)).toBe(false)

      act(() => {
        result.current.openDialog("edit", makeFakeLesson({ id: "lesson-2" }))
      })
      const second = result.current.dialogSessionId
      expect(second).toBeGreaterThan(first)
      expect(result.current.isDialogSessionCurrent(second)).toBe(true)
      expect(result.current.isDialogSessionCurrent(first)).toBe(false)
    })

    it("moves to a newer session when the dialog closes, so pending work of the closed dialog is stale", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.openDialog("details", makeFakeLesson())
      })
      const open = result.current.dialogSessionId
      expect(result.current.isDialogSessionCurrent(open)).toBe(true)

      act(() => {
        result.current.closeDialog()
      })

      expect(result.current.dialogSessionId).toBeGreaterThan(open)
      expect(result.current.isDialogSessionCurrent(open)).toBe(false)
      expect(result.current.isDialogSessionCurrent(result.current.dialogSessionId)).toBe(true)
    })
  })

  describe("snackbar state", () => {
    it("showSnackbar sets message and default 'success' severity", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.showSnackbar("Lesson saved!")
      })

      expect(result.current.snackbarMessage).toBe("Lesson saved!")
      expect(result.current.snackbarSeverity).toBe("success")
    })

    it("showSnackbar with 'error' severity", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.showSnackbar("Failed to save", "error")
      })

      expect(result.current.snackbarMessage).toBe("Failed to save")
      expect(result.current.snackbarSeverity).toBe("error")
    })

    it("hideSnackbar clears message", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.showSnackbar("Saved!")
      })

      expect(result.current.snackbarMessage).toBe("Saved!")

      act(() => {
        result.current.hideSnackbar()
      })

      expect(result.current.snackbarMessage).toBeNull()
    })

    it("hideSnackbar preserves severity for next snackbar", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.showSnackbar("Error!", "error")
      })

      act(() => {
        result.current.hideSnackbar()
      })

      // Severity stays until next showSnackbar call changes it
      expect(result.current.snackbarSeverity).toBe("error")
    })
  })

  describe("addDay state", () => {
    it("setAddDay updates addDay state", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.setAddDay("Tuesday")
      })

      expect(result.current.addDay).toBe("Tuesday")
    })

    it("setAddDay with null clears addDay", () => {
      const { result } = renderHook(() => useSchedulePage(), { wrapper })

      act(() => {
        result.current.setAddDay("Wednesday")
      })

      act(() => {
        result.current.setAddDay(null)
      })

      expect(result.current.addDay).toBeNull()
    })
  })
})
