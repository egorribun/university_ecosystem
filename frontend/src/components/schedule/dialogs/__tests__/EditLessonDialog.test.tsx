import { useEffect, type ReactNode } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, it, expect, vi } from "vitest"
import { AxiosError, AxiosHeaders } from "axios"

// The account field has its own tests and needs a query client and a session.
vi.mock("@/components/schedule/dialogs/TeacherAccountField", () => ({
  TeacherAccountField: () => null,
}))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import api from "@/api/client"
import * as logger from "@/app/logger"
import { EditLessonDialog } from "@/components/schedule/dialogs/EditLessonDialog"
import { LessonDetailsDialog } from "@/components/schedule/dialogs/LessonDetailsDialog"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import type { Lesson } from "@/components/schedule/scheduleUtils"

const SAMPLE: Lesson = {
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Линейная алгебра",
  teacher: "Иванова Е.А.",
  room: "ГУК-305",
  lesson_type: "lecture",
  group_id: "g1",
}

const baseProps = {
  lessonTypeOptions: [
    { value: "lecture", label: "Лекция" },
    { value: "practice", label: "Практика" },
  ],
  toBackendLessonType: (v?: string | null) => v ?? "lecture",
  applyScheduleUpdate: vi.fn(),
  refresh: vi.fn(),
}

function OpenEditHarness({ children }: { children: ReactNode }) {
  const { openDialog } = useSchedulePage()
  useEffect(() => {
    openDialog("edit", SAMPLE)
  }, [openDialog])
  return <>{children}</>
}

function OpenDetailsHarness({ lesson, children }: { lesson: Lesson; children: ReactNode }) {
  const { openDialog } = useSchedulePage()
  useEffect(() => {
    openDialog("details", lesson)
  }, [openDialog, lesson])
  return <>{children}</>
}

function renderDialog(props = baseProps) {
  return render(
    <SchedulePageProvider>
      <OpenEditHarness>
        <EditLessonDialog {...props} />
      </OpenEditHarness>
    </SchedulePageProvider>
  )
}

function SnackbarProbe() {
  const { snackbarMessage, snackbarSeverity } = useSchedulePage()
  return snackbarMessage ? (
    <div role={snackbarSeverity === "error" ? "alert" : "status"}>{snackbarMessage}</div>
  ) : null
}

describe("EditLessonDialog", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders the edit form seeded from the selected lesson when open", () => {
    renderDialog()
    expect(screen.getByText("schedule:dialog.editTitle")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Линейная алгебра")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Иванова Е.А.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeInTheDocument()
  })

  it("renders no empty paragraph while there is no save error", () => {
    renderDialog()

    const dialog = screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })
    const paragraphs = dialog.querySelectorAll("p")
    expect(paragraphs.length).toBeGreaterThan(0)
    for (const paragraph of paragraphs) expect(paragraph).not.toBeEmptyDOMElement()
  })

  it("starts from an empty form when reopened without a lesson after an earlier session", async () => {
    const user = userEvent.setup()
    function Controls() {
      const { openDialog } = useSchedulePage()
      return (
        <>
          <button type="button" onClick={() => openDialog("edit", SAMPLE)}>
            open with lesson
          </button>
          <button type="button" onClick={() => openDialog("edit")}>
            open without lesson
          </button>
        </>
      )
    }
    render(
      <SchedulePageProvider>
        <Controls />
        <EditLessonDialog {...baseProps} />
      </SchedulePageProvider>
    )

    await user.click(screen.getByRole("button", { name: "open with lesson" }))
    expect(screen.getByDisplayValue("Линейная алгебра")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    await user.click(screen.getByRole("button", { name: "open without lesson" }))

    expect(screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })).toBeInTheDocument()
    expect(screen.queryByDisplayValue("Линейная алгебра")).not.toBeInTheDocument()
  })

  it("closes the dialog when cancel is clicked", async () => {
    const user = userEvent.setup()
    renderDialog()
    expect(screen.getByText("schedule:dialog.editTitle")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByText("schedule:dialog.editTitle")).not.toBeInTheDocument()
  })

  it("names the edit dialog from its visible title", () => {
    renderDialog()

    expect(screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })).toBeInTheDocument()
  })

  it("reports a failed save without an optimistic cache result", async () => {
    const user = userEvent.setup()
    const applyScheduleUpdate = vi.fn(() => undefined)
    const saveError = new Error("No active schedule")
    const patchSpy = vi.spyOn(api, "patch").mockRejectedValueOnce(saveError)
    const logErrorSpy = vi.spyOn(logger, "logError").mockImplementation(() => undefined)

    render(
      <SchedulePageProvider>
        <OpenEditHarness>
          <EditLessonDialog {...baseProps} applyScheduleUpdate={applyScheduleUpdate} />
          <SnackbarProbe />
        </OpenEditHarness>
      </SchedulePageProvider>
    )

    await user.type(screen.getByLabelText("schedule:form.room"), "a")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("schedule:snackbar.updateError")
    // The PATCH carries only the edited ScheduleUpdate fields, not the row id or weekday.
    expect(JSON.parse(JSON.stringify(patchSpy.mock.calls[0]))).toStrictEqual([
      "/schedule/l1",
      { room: `${SAMPLE.room}a` },
    ])
    expect(applyScheduleUpdate).toHaveBeenCalledTimes(1)
    expect(applyScheduleUpdate).toHaveBeenCalledWith(expect.any(Function))
    expect(logErrorSpy).toHaveBeenCalledWith("Failed to update lesson", saveError)
  })

  it("names a conflict on the form as soon as the save is refused", async () => {
    const user = userEvent.setup()
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
    vi.spyOn(api, "patch").mockRejectedValueOnce(
      new AxiosError("Conflict", "ERR_BAD_REQUEST", undefined, undefined, {
        data: {},
        status: 409,
        statusText: "Conflict",
        headers: {},
        config: { headers: new AxiosHeaders() },
      })
    )

    renderDialog()
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await act(async () => {})

    expect(screen.getByRole("dialog")).toHaveTextContent("schedule:lesson.conflict")
  })

  it("reports a conflict and rolls back the optimistic lesson", async () => {
    const user = userEvent.setup()
    const original = { ...SAMPLE }
    let schedule = [original]
    const applyScheduleUpdate = vi.fn((updater: (lessons: Lesson[]) => Lesson[]) => {
      schedule = updater(schedule)
      return schedule
    })
    vi.spyOn(api, "patch").mockRejectedValueOnce(
      new AxiosError("Conflict", "ERR_BAD_REQUEST", undefined, undefined, {
        data: { detail: "Schedule entry conflicts with an existing event" },
        status: 409,
        statusText: "Conflict",
        headers: {},
        config: { headers: new AxiosHeaders() },
      })
    )
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)

    render(
      <SchedulePageProvider>
        <OpenEditHarness>
          <EditLessonDialog {...baseProps} applyScheduleUpdate={applyScheduleUpdate} />
          <SnackbarProbe />
        </OpenEditHarness>
      </SchedulePageProvider>
    )
    await user.clear(screen.getByLabelText("schedule:form.subject"))
    await user.type(screen.getByLabelText("schedule:form.subject"), "Changed subject")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("schedule:lesson.conflict")
    expect(schedule).toEqual([original])
    expect(applyScheduleUpdate).toHaveBeenCalledTimes(2)
  })

  it("keeps the generic error for an offline save failure", async () => {
    const user = userEvent.setup()
    vi.spyOn(api, "patch").mockRejectedValueOnce(new AxiosError("Network Error", "ERR_NETWORK"))
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)

    render(
      <SchedulePageProvider>
        <OpenEditHarness>
          <EditLessonDialog {...baseProps} />
          <SnackbarProbe />
        </OpenEditHarness>
      </SchedulePageProvider>
    )
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("schedule:snackbar.updateError")
  })

  it.each([
    ["Линейная алгебра", "Линейная алгебра"],
    ["", "schedule:dialog.detailsFallback"],
  ])("names lesson details for subject %j", (subject, name) => {
    const lesson = { ...SAMPLE, subject }
    render(
      <SchedulePageProvider>
        <OpenDetailsHarness lesson={lesson}>
          <LessonDetailsDialog
            userRole="student"
            getLessonTypeColor={() => "#123456"}
            getLessonTypeLabel={(value) => value ?? ""}
          />
        </OpenDetailsHarness>
      </SchedulePageProvider>
    )

    expect(screen.getByRole("dialog", { name })).toBeInTheDocument()
  })

  it("rejects inverted/equal time ranges and keeps EditLessonDialog open until PATCH settles", async () => {
    const user = userEvent.setup()
    let resolvePatch!: () => void
    vi.spyOn(api, "patch").mockImplementationOnce(
      () => new Promise((resolve) => (resolvePatch = () => resolve({ data: {} })))
    )

    renderDialog()
    const startInput = screen.getByLabelText("schedule:form.startTime")
    const endInput = screen.getByLabelText("schedule:form.endTime")
    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })

    // Inverted range: 11:00 -> 10:30 disables Save and shows inline error.
    await user.clear(startInput)
    await user.type(startInput, "11:00")
    expect(saveButton).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent("schedule:form.invalidTimeRange")

    // Equal range: 10:30 -> 10:30 also disables Save.
    await user.clear(startInput)
    await user.type(startInput, "10:30")
    expect(saveButton).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent("schedule:form.invalidTimeRange")

    // Valid range re-enables Save and clears inline time error.
    await user.clear(startInput)
    await user.type(startInput, "09:00")
    await user.clear(endInput)
    await user.type(endInput, "10:30")
    expect(saveButton).toBeEnabled()
    expect(screen.queryByText("schedule:form.invalidTimeRange")).not.toBeInTheDocument()

    // Click Save -> dialog MUST stay open while PATCH is in flight.
    await user.click(saveButton)
    expect(screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })).toBeInTheDocument()
    expect(saveButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      resolvePatch()
    })
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "schedule:dialog.editTitle" })
      ).not.toBeInTheDocument()
    )
  })

  it("keeps EditLessonDialog open with inline error feedback when PATCH rejects", async () => {
    const user = userEvent.setup()
    vi.spyOn(api, "patch").mockRejectedValueOnce(new Error("422"))
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)

    renderDialog()
    const saveButton = screen.getByRole("button", { name: "common:buttons.save" })
    await user.click(saveButton)

    expect(await screen.findByText("schedule:snackbar.updateError")).toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })).toBeInTheDocument()
    expect(saveButton).not.toHaveAttribute("aria-busy", "true")
    expect(saveButton).toBeEnabled()
  })
})

const OTHER: Lesson = { ...SAMPLE, id: "l2", subject: "Дискретная математика", room: "ГУК-101" }

describe("EditLessonDialog and a save that settles after its form was left", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function Openers() {
    const { openDialog } = useSchedulePage()
    return (
      <>
        <button type="button" onClick={() => openDialog("edit", SAMPLE)}>
          edit first
        </button>
        <button type="button" onClick={() => openDialog("edit", OTHER)}>
          edit second
        </button>
        <button type="button" onClick={() => openDialog("details", SAMPLE)}>
          show first
        </button>
        <button type="button" onClick={() => openDialog("details", OTHER)}>
          show second
        </button>
      </>
    )
  }

  function renderBoth() {
    render(
      <SchedulePageProvider>
        <Openers />
        <SnackbarProbe />
        <LessonDetailsDialog
          userRole="admin"
          userId="1"
          getLessonTypeColor={() => "#000"}
          getLessonTypeLabel={() => "lecture"}
        />
        <EditLessonDialog {...baseProps} />
      </SchedulePageProvider>
    )
  }

  /** Saves the first lesson, leaves its form and keeps the request unsettled. */
  async function saveFirstAndCancel() {
    const user = userEvent.setup()
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
    let succeed!: () => void
    let fail!: () => void
    const patch = vi.spyOn(api, "patch").mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          succeed = () => resolve({ data: {} })
          fail = () => reject(new Error("offline"))
        })
    )
    renderBoth()
    await user.click(screen.getByRole("button", { name: "edit first" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    return {
      user,
      patch,
      succeed: () => act(async () => succeed()),
      fail: () => act(async () => fail()),
    }
  }

  const editForm = () => screen.getByRole("dialog", { name: "schedule:dialog.editTitle" })
  const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })

  it("keeps a late failure off the form reached through another lesson's details", async () => {
    const { user, fail } = await saveFirstAndCancel()
    await user.click(screen.getByRole("button", { name: "show second" }))

    await fail()
    await user.click(screen.getByRole("button", { name: "common:buttons.edit" }))

    expect(editForm()).not.toHaveTextContent("schedule:snackbar.updateError")
    expect(screen.getByDisplayValue("Дискретная математика")).toBeInTheDocument()
  })

  it("reports a late failure in a toast, not on another lesson's open form", async () => {
    const { user, fail } = await saveFirstAndCancel()
    await user.click(screen.getByRole("button", { name: "edit second" }))

    await fail()

    expect(editForm()).not.toHaveTextContent("schedule:snackbar.updateError")
    expect(screen.getByRole("alert", { hidden: true })).toHaveTextContent(
      "schedule:snackbar.updateError"
    )
  })

  it("leaves a form opened since in place when a late save succeeds", async () => {
    const { user, succeed } = await saveFirstAndCancel()
    await user.click(screen.getByRole("button", { name: "edit second" }))

    await succeed()

    expect(editForm()).toBeInTheDocument()
    expect(screen.getByDisplayValue("Дискретная математика")).toBeInTheDocument()
    expect(screen.getByRole("status", { hidden: true })).toHaveTextContent(
      "schedule:snackbar.updated"
    )
  })

  it("saves another lesson while the first save is pending and stays busy with it", async () => {
    const { user, patch, succeed } = await saveFirstAndCancel()
    patch.mockImplementationOnce(() => new Promise(() => undefined))
    await user.click(screen.getByRole("button", { name: "edit second" }))
    expect(saveButton()).not.toHaveAttribute("aria-busy")

    await user.click(saveButton())
    expect(patch).toHaveBeenLastCalledWith(`/schedule/${OTHER.id}`, expect.anything())
    await succeed()

    expect(saveButton()).toHaveAttribute("aria-busy", "true")
  })

  it("keeps a lesson busy on reopening until its save settles, however others fare", async () => {
    const { user, patch, fail } = await saveFirstAndCancel()
    patch.mockImplementation(() => Promise.resolve({ data: {} }))
    await user.click(screen.getByRole("button", { name: "edit second" }))
    await user.click(saveButton())
    await user.click(screen.getByRole("button", { name: "edit second" }))
    expect(saveButton()).not.toHaveAttribute("aria-busy")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))

    await user.click(screen.getByRole("button", { name: "edit first" }))
    expect(saveButton()).toHaveAttribute("aria-busy", "true")
    await fail()

    expect(saveButton()).not.toHaveAttribute("aria-busy", "true")
    await user.click(saveButton())
    expect(patch).toHaveBeenCalledTimes(3)
    expect(patch).toHaveBeenLastCalledWith(`/schedule/${SAMPLE.id}`, expect.anything())
  })

  it("sends a lesson once at a time, so failed saves leave the list as it was", async () => {
    const user = userEvent.setup()
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
    const failures: Array<() => void> = []
    const patch = vi
      .spyOn(api, "patch")
      .mockImplementation(
        () => new Promise((_, reject) => failures.push(() => reject(new Error("offline"))))
      )
    let listed: Lesson[] = [SAMPLE]
    function EditListed() {
      const { openDialog, closeDialog } = useSchedulePage()
      return (
        <>
          <button type="button" onClick={() => openDialog("edit", listed[0])}>
            edit listed
          </button>
          <button type="button" onClick={closeDialog}>
            close from the page
          </button>
        </>
      )
    }
    render(
      <SchedulePageProvider>
        <EditListed />
        <EditLessonDialog
          {...baseProps}
          applyScheduleUpdate={(update) => (listed = update(listed))}
        />
      </SchedulePageProvider>
    )
    const saveRoom = async (room: string) => {
      await user.click(screen.getByRole("button", { name: "edit listed" }))
      await user.clear(screen.getByLabelText("schedule:form.room"))
      await user.type(screen.getByLabelText("schedule:form.room"), room)
      await user.click(saveButton())
      // Only the page can close the form while its save runs (a group change does).
      fireEvent.click(screen.getByRole("button", { name: "close from the page" }))
    }

    await saveRoom("101")
    await saveRoom("202")
    await act(async () => failures.forEach((failNow) => failNow()))

    expect(patch).toHaveBeenCalledTimes(1)
    expect(listed[0]?.room).toBe(SAMPLE.room)
  })

  it("takes the saved lesson again each time the form is opened from its details", async () => {
    const user = userEvent.setup()
    renderBoth()
    await user.click(screen.getByRole("button", { name: "edit second" }))
    await user.type(screen.getByLabelText("schedule:form.room"), " draft")

    // The page context keeps the same lesson object between its two dialogs.
    fireEvent.click(screen.getByText("show second"))
    await user.click(screen.getByRole("button", { name: "common:buttons.edit" }))

    expect(screen.getByLabelText("schedule:form.room")).toHaveValue(OTHER.room)
  })
})

const ALIAS_LESSON: Lesson = {
  ...SAMPLE,
  id: "l-alias",
  lesson_type: "ПЗ",
}

const ALIAS_IDS: Record<string, string> = {
  ПЗ: "practice",
  Лекция: "lecture",
  Семинар: "seminar",
  Lecture: "lecture",
}

const BACKEND_TYPES: Record<string, string> = {
  lecture: "lecture_backend",
  practice: "practice_backend",
}

function OpenAliasHarness({ children }: { children: ReactNode }) {
  const { openDialog } = useSchedulePage()
  useEffect(() => {
    openDialog("edit", ALIAS_LESSON)
  }, [openDialog])
  return <>{children}</>
}

function renderAliasDialog() {
  const props = {
    lessonTypeOptions: baseProps.lessonTypeOptions,
    toBackendLessonType: (v?: string | null) => (v ? (BACKEND_TYPES[v] ?? v) : ""),
    toLessonTypeId: (v?: string | null) => (v ? (ALIAS_IDS[v] ?? v) : ""),
    applyScheduleUpdate: vi.fn(),
    refresh: vi.fn(),
  }
  const view = render(
    <SchedulePageProvider>
      <OpenAliasHarness>
        <EditLessonDialog {...props} />
      </OpenAliasHarness>
    </SchedulePageProvider>
  )
  return { ...view, props }
}

describe("EditLessonDialog with backend lesson type aliases", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("displays the localized label for a backend alias instead of the placeholder", () => {
    renderAliasDialog()
    const trigger = screen.getByRole("combobox", { name: "schedule:form.lessonType" })
    expect(trigger).toHaveTextContent("Практика")
    expect(trigger).not.toHaveTextContent("schedule:form.lessonType")
  })

  it("omits lesson_type when saving only a room edit on an aliased lesson", async () => {
    const user = userEvent.setup()
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce({ data: {} })
    renderAliasDialog()

    await user.type(screen.getByLabelText("schedule:form.room"), "a")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1))
    const [url, rawBody] = patchSpy.mock.calls[0]!
    expect(url).toBe(`/schedule/${ALIAS_LESSON.id}`)
    const body = JSON.parse(JSON.stringify(rawBody)) as Record<string, unknown>
    expect(body).toStrictEqual({ room: `${ALIAS_LESSON.room}a` })
    expect(body).not.toHaveProperty("lesson_type")
  })

  it("sends the mapped backend lesson type after selecting a new option", async () => {
    const user = userEvent.setup()
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce({ data: {} })
    const { props } = renderAliasDialog()

    await user.click(screen.getByRole("combobox", { name: "schedule:form.lessonType" }))
    await user.click(await screen.findByRole("option", { name: "Лекция" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1))
    const [url, rawBody] = patchSpy.mock.calls[0]!
    expect(url).toBe(`/schedule/${ALIAS_LESSON.id}`)
    const body = JSON.parse(JSON.stringify(rawBody)) as Record<string, unknown>
    expect(body).toStrictEqual({ lesson_type: props.toBackendLessonType("lecture") })
  })

  it("treats switching an aliased lesson type away and back as unchanged on cancel", async () => {
    const user = userEvent.setup()
    renderAliasDialog()

    await user.click(screen.getByRole("combobox", { name: "schedule:form.lessonType" }))
    await user.click(await screen.findByRole("option", { name: "Лекция" }))
    await user.click(screen.getByRole("combobox", { name: "schedule:form.lessonType" }))
    await user.click(await screen.findByRole("option", { name: "Практика" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("omits lesson_type when saving a room edit after switching an aliased type away and back", async () => {
    const user = userEvent.setup()
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce({ data: {} })
    renderAliasDialog()

    await user.click(screen.getByRole("combobox", { name: "schedule:form.lessonType" }))
    await user.click(await screen.findByRole("option", { name: "Лекция" }))
    await user.click(screen.getByRole("combobox", { name: "schedule:form.lessonType" }))
    await user.click(await screen.findByRole("option", { name: "Практика" }))
    await user.type(screen.getByLabelText("schedule:form.room"), "a")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1))
    const [url, rawBody] = patchSpy.mock.calls[0]!
    expect(url).toBe(`/schedule/${ALIAS_LESSON.id}`)
    const body = JSON.parse(JSON.stringify(rawBody)) as Record<string, unknown>
    expect(body).toStrictEqual({ room: `${ALIAS_LESSON.room}a` })
    expect(body).not.toHaveProperty("lesson_type")
  })
})
