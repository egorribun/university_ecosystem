import { AxiosError, AxiosHeaders } from "axios"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type FocusTrapModule = typeof import("focus-trap")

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
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

vi.mock("@/components/schedule/dialogs/TeacherAccountField", () => ({
  TeacherAccountField: ({
    onChange,
  }: {
    onChange: (accountId: string | null, fullName?: string) => void
  }) => (
    <button type="button" onClick={() => onChange(null)}>
      remove-account
    </button>
  ),
}))

import api from "@/api/client"
import * as logger from "@/app/logger"
import { EditLessonDialog } from "@/components/schedule/dialogs/EditLessonDialog"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

const LESSON: Lesson = {
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Ada Lovelace",
  room: "A-101",
  lesson_type: "lecture",
  group_id: "g1",
}

const LINKED_LESSON: Lesson = {
  ...LESSON,
  teacher_id: "t-1",
}

const LESSON_TYPE_OPTIONS = [
  { value: "lecture", label: "Lecture" },
  { value: "practice", label: "Practice" },
]

function Controls() {
  const { openDialog, closeDialog } = useSchedulePage()
  return (
    <>
      <button type="button" onClick={() => openDialog("edit", LESSON)}>
        edit lesson
      </button>
      <button type="button" onClick={() => openDialog("edit", LINKED_LESSON)}>
        edit linked
      </button>
      <button type="button" onClick={closeDialog}>
        close from outside
      </button>
    </>
  )
}

function SnackbarProbe() {
  const { snackbarMessage, snackbarSeverity } = useSchedulePage()
  return snackbarMessage ? (
    <div role={snackbarSeverity === "error" ? "alert" : "status"}>{snackbarMessage}</div>
  ) : null
}

function renderEditDialog(overrides: Partial<Parameters<typeof EditLessonDialog>[0]> = {}) {
  const props: Parameters<typeof EditLessonDialog>[0] = {
    lessonTypeOptions: LESSON_TYPE_OPTIONS,
    toBackendLessonType: (value) => value ?? "lecture",
    applyScheduleUpdate: vi.fn((updater: (prev: Lesson[]) => Lesson[]) => updater([LESSON])),
    refresh: vi.fn(),
    ...overrides,
  }
  render(
    <SchedulePageProvider>
      <Controls />
      <SnackbarProbe />
      <EditLessonDialog {...props} />
    </SchedulePageProvider>
  )
  return props
}

function httpError(status: number, statusText: string) {
  return new AxiosError(statusText, "ERR_BAD_RESPONSE", undefined, undefined, {
    data: {},
    status,
    statusText,
    headers: new AxiosHeaders(),
    config: { headers: new AxiosHeaders() },
  })
}

describe("EditLessonDialog contracts", () => {
  beforeEach(() => {
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("asks to discard when only the teacher account link is removed", async () => {
    const user = userEvent.setup()
    renderEditDialog()

    await user.click(screen.getByRole("button", { name: "edit linked" }))
    await user.click(screen.getByRole("button", { name: "remove-account" }))
    await user.keyboard("{Escape}")

    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })).toBeInTheDocument()
  })

  it("calls refresh when a succeeded save receipt is current", async () => {
    const user = userEvent.setup()
    const invalidate = vi.fn().mockResolvedValue(undefined)
    const refresh = vi.fn()
    vi.spyOn(api, "patch").mockResolvedValueOnce({ data: {} })

    renderEditDialog({
      refresh,
      applyScheduleUpdate: vi.fn((updater: (previous: Lesson[]) => Lesson[]) => ({
        schedule: updater([LESSON]),
        isCurrent: () => true,
        invalidate,
      })),
    })

    await user.click(screen.getByRole("button", { name: "edit lesson" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    expect(invalidate).not.toHaveBeenCalled()
  })

  it("shows the generic update error for a non-409 HTTP error response", async () => {
    const user = userEvent.setup()
    vi.spyOn(api, "patch").mockRejectedValueOnce(httpError(500, "Internal Server Error"))

    renderEditDialog()

    await user.click(screen.getByRole("button", { name: "edit lesson" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await act(async () => {})

    expect(screen.getByRole("alert")).toHaveTextContent("schedule:snackbar.updateError")
    expect(screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })).not.toHaveTextContent(
      "schedule:lesson.conflict"
    )
  })

  it("keeps fields, cancel, and status unlocked when reopening a saving lesson", async () => {
    const user = userEvent.setup()
    vi.spyOn(api, "patch").mockReturnValueOnce(new Promise(() => undefined))

    renderEditDialog()

    await user.click(screen.getByRole("button", { name: "edit lesson" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await user.click(screen.getByRole("button", { name: "close from outside" }))
    await user.click(screen.getByRole("button", { name: "edit lesson" }))

    expect(screen.getByRole("textbox", { name: "schedule:form.subject" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toBeEnabled()
    expect(screen.queryByText("common:statuses.saving")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toHaveAttribute(
      "aria-busy",
      "true"
    )
  })
})
