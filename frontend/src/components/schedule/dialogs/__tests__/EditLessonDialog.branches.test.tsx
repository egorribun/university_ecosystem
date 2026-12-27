import { useEffect, type ReactNode } from "react"
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi, beforeEach } from "vitest"

const apiMocks = vi.hoisted(() => ({
  patch: vi.fn(() => Promise.resolve({ data: {} })),
}))
const translationMocks = vi.hoisted(() => ({
  useTranslation: vi.fn(() => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  })),
}))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    default: { patch: apiMocks.patch },
  }
})
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/components/schedule/dialogs/TeacherAccountField", () => ({
  TeacherAccountField: ({
    value,
    onChange,
  }: {
    value: string | null | undefined
    onChange: (accountId: string | null, fullName?: string) => void
  }) => (
    <>
      <output data-testid="teacher-account">{value ?? ""}</output>
      <button type="button" onClick={() => onChange("t-1", "Ada Lovelace")}>
        choose-account
      </button>
      <button type="button" onClick={() => onChange(null)}>
        remove-account
      </button>
    </>
  ),
}))
vi.mock("react-i18next", () => ({
  useTranslation: translationMocks.useTranslation,
}))

import {
  buildLessonUpdatePayload,
  createLessonChoiceUpdater,
  createLessonFieldUpdater,
  createLessonParityUpdater,
  createLessonTimeUpdater,
  createOptimisticLessonUpdater,
  createRollbackUpdater,
  createTeacherAccountUpdater,
  EditLessonDialog,
  getLessonDatePart,
  getLessonTimeZoneSuffix,
  isEditLessonFormValid,
  replaceLessonById,
  updateLessonField,
  updateLessonParity,
  updateLessonTimeField,
} from "@/components/schedule/dialogs/EditLessonDialog"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { logError } from "@/app/logger"

// Lesson with bare HH:MM start/end (no "T") — exercises the else-branch in the
// time onChange handlers (datePart from `new Date()`).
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

// Lesson with ISO datetime start/end — exercises the "T"-includes branch in the
// time onChange handlers (datePart from the existing ISO string).
const ISO_SAMPLE: Lesson = {
  ...SAMPLE,
  id: "l2",
  start_time: "2026-01-15T09:00:00",
  end_time: "2026-01-15T10:30:00",
}

// The page opens the dialog with the GET /schedule row, which keeps read-only response
// fields that the backend ScheduleUpdate schema rejects (extra="forbid").
const RESPONSE_ROW: Lesson = Object.assign({}, ISO_SAMPLE, {
  created_at: "2026-01-10T08:00:00Z",
  lesson_type_display: "Лекция",
})

// GET /schedule serializes stored UTC times with a "Z" suffix (timezone-aware).
const AWARE_ROW: Lesson = {
  ...SAMPLE,
  id: "l3",
  start_time: "1970-01-05T09:00:00Z",
  end_time: "1970-01-05T10:30:00Z",
}

/** The body as the server reads it: JSON drops the fields left undefined. */
const sent = (payload: object) => JSON.parse(JSON.stringify(payload)) as Record<string, unknown>

const patchedBody = () => sent((apiMocks.patch.mock.calls.at(-1) as unknown as [string, object])[1])

const RESPONSE_ROW_UPDATE = {
  subject: "Линейная алгебра",
  teacher: "Иванова Е.А.",
  room: "ГУК-305",
  lesson_type: "lecture",
  start_time: "2026-01-15T09:00:00",
  end_time: "2026-01-15T10:30:00",
  parity: "both",
}

function makeBaseProps() {
  const unrelatedLesson = { ...SAMPLE, id: "unrelated" }
  return {
    schedule: [SAMPLE, unrelatedLesson],
    lessonTypeOptions: [
      { value: "lecture", label: "Лекция" },
      { value: "practice", label: "Практика" },
    ],
    toBackendLessonType: (v?: string | null) => v ?? "lecture",
    applyScheduleUpdate: vi.fn((updater: (prev: Lesson[]) => Lesson[]) =>
      updater([SAMPLE, unrelatedLesson])
    ),
    refresh: vi.fn(),
  }
}

function OpenEditHarness({ lesson, children }: { lesson: Lesson; children: ReactNode }) {
  const { openDialog } = useSchedulePage()
  useEffect(() => {
    openDialog("edit", lesson)
  }, [openDialog, lesson])
  return <>{children}</>
}

function renderDialog(props: Parameters<typeof EditLessonDialog>[0], lesson: Lesson = SAMPLE) {
  return render(
    <SchedulePageProvider>
      <OpenEditHarness lesson={lesson}>
        <EditLessonDialog {...props} />
      </OpenEditHarness>
    </SchedulePageProvider>
  )
}

describe("EditLessonDialog — branches", () => {
  beforeEach(() => {
    apiMocks.patch.mockClear()
    apiMocks.patch.mockResolvedValue({ data: {} })
    vi.mocked(logError).mockClear()
    translationMocks.useTranslation.mockClear()
  })

  it("keeps edit validation and date extraction contracts explicit", () => {
    expect(isEditLessonFormValid(SAMPLE)).toBe(true)
    expect(isEditLessonFormValid({ ...SAMPLE, subject: "   " })).toBe(false)
    expect(isEditLessonFormValid({ ...SAMPLE, start_time: "" })).toBe(false)
    expect(isEditLessonFormValid({ ...SAMPLE, end_time: "" })).toBe(false)
    expect(isEditLessonFormValid(null)).toBe(false)

    const now = new Date("2026-02-03T12:00:00.000Z")
    expect(getLessonDatePart("2026-01-15T09:00:00", now)).toBe("2026-01-15")
    expect(getLessonDatePart("09:00", now)).toBe("2026-02-03")
    expect(getLessonDatePart(null, now)).toBe("2026-02-03")

    const updatedSubject = updateLessonField(SAMPLE, "subject", "Discrete")
    expect(updatedSubject.subject).toBe("Discrete")
    expect(SAMPLE.subject).toBe("Линейная алгебра")
    expect(updateLessonTimeField(ISO_SAMPLE, "start_time", "08:30", now).start_time).toBe(
      "2026-01-15T08:30:00"
    )
    expect(updateLessonTimeField(SAMPLE, "end_time", "11:45", now).end_time).toBe(
      "2026-02-03T11:45:00"
    )
    expect(updateLessonParity(SAMPLE, "odd").parity).toBe("odd")
    expect(createLessonFieldUpdater("room", "B-202")(SAMPLE)?.room).toBe("B-202")
    expect(createLessonTimeUpdater("start_time", "07:30", now)(SAMPLE)?.start_time).toBe(
      "2026-02-03T07:30:00"
    )
    expect(createLessonChoiceUpdater("practice")(SAMPLE)?.lesson_type).toBe("practice")
    expect(createLessonParityUpdater("even")(SAMPLE)?.parity).toBe("even")
    expect(createLessonFieldUpdater("subject", "ignored")(null)).toBeNull()
    expect(createLessonTimeUpdater("start_time", "07:30", now)(null)).toBeNull()
    expect(createLessonChoiceUpdater("practice")(null)).toBeNull()
    expect(createLessonParityUpdater("even")(null)).toBeNull()

    const changed = { ...SAMPLE, subject: "Changed" }
    const optimistic = { ...SAMPLE, subject: "Optimistic" }
    expect(replaceLessonById([SAMPLE], SAMPLE.id, changed)).toEqual([changed])
    expect(createOptimisticLessonUpdater(SAMPLE.id, optimistic)([SAMPLE])).toEqual([optimistic])
    const rollback = createRollbackUpdater(optimistic, SAMPLE)
    expect(rollback([optimistic])).toEqual([SAMPLE])
    expect(rollback([{ ...optimistic, subject: "Newer edit" }])).toEqual([
      { ...optimistic, subject: "Newer edit" },
    ])
    expect(rollback([])).toEqual([])
  })

  it("edits every text field (subject/teacher/room) via change handlers", () => {
    const props = makeBaseProps()
    renderDialog(props)

    const subject = screen.getByDisplayValue("Линейная алгебра")
    fireEvent.change(subject, { target: { value: "Дискретная математика" } })
    expect(screen.getByDisplayValue("Дискретная математика")).toBeInTheDocument()

    const teacher = screen.getByDisplayValue("Иванова Е.А.")
    fireEvent.change(teacher, { target: { value: "Петров В.П." } })
    expect(screen.getByDisplayValue("Петров В.П.")).toBeInTheDocument()

    const room = screen.getByDisplayValue("ГУК-305")
    fireEvent.change(room, { target: { value: "ЛК-201" } })
    expect(screen.getByDisplayValue("ЛК-201")).toBeInTheDocument()
  })

  it("passes both schedule and common namespaces to i18next", () => {
    renderDialog(makeBaseProps())
    expect(translationMocks.useTranslation).toHaveBeenCalledWith(["schedule", "common"])
  })

  it("renders empty values for nullable lesson metadata", () => {
    const nullableLesson = {
      ...SAMPLE,
      subject: null,
      teacher: null,
      room: null,
      lesson_type: null,
    } as unknown as Lesson

    renderDialog(makeBaseProps(), nullableLesson)

    expect(screen.getByLabelText("schedule:form.subject")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.teacher")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.room")).toHaveValue("")
    expect(screen.getAllByRole("combobox")[0]).toHaveTextContent("schedule:form.lessonType")
  })

  it("edits start/end time on a bare HH:MM lesson (Date() datePart else-branch)", () => {
    const props = makeBaseProps()
    renderDialog(props)

    const start = screen.getByDisplayValue("09:00")
    fireEvent.change(start, { target: { value: "11:15" } })
    expect(screen.getByDisplayValue("11:15")).toBeInTheDocument()

    const end = screen.getByDisplayValue("10:30")
    fireEvent.change(end, { target: { value: "12:45" } })
    expect(screen.getByDisplayValue("12:45")).toBeInTheDocument()
  })

  it("edits start/end time on an ISO datetime lesson (existing-datePart branch)", () => {
    const props = makeBaseProps()
    renderDialog(props, ISO_SAMPLE)

    const start = screen.getByDisplayValue("09:00")
    fireEvent.change(start, { target: { value: "08:30" } })
    expect(screen.getByDisplayValue("08:30")).toBeInTheDocument()

    const end = screen.getByDisplayValue("10:30")
    fireEvent.change(end, { target: { value: "11:00" } })
    expect(screen.getByDisplayValue("11:00")).toBeInTheDocument()
  })

  it("changes the lesson type via the Select onValueChange handler", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props)

    // First combobox is the lesson-type select (Лекция currently selected).
    const comboboxes = screen.getAllByRole("combobox")
    await user.click(comboboxes[0]!)
    await user.click(screen.getByRole("option", { name: "Практика" }))
    expect(comboboxes[0]!).toHaveTextContent("Практика")
  })

  it("changes the parity via the parity Select onValueChange handler", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props)

    // Last combobox is the week/parity select.
    const comboboxes = screen.getAllByRole("combobox")
    await user.click(comboboxes[comboboxes.length - 1]!)
    await user.click(screen.getByRole("option", { name: "schedule:week.odd" }))
    expect(comboboxes[comboboxes.length - 1]!).toHaveTextContent("schedule:week.odd")
  })

  it("saves successfully: optimistic update, PATCH, success snackbar, refresh, close", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props)

    await user.type(screen.getByLabelText("schedule:form.subject"), " II")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
    expect(apiMocks.patch).toHaveBeenCalledWith(
      "/schedule/l1",
      expect.objectContaining({
        subject: "Линейная алгебра II",
      })
    )
    // Optimistic update applied + refresh fired on success.
    expect(props.applyScheduleUpdate).toHaveBeenCalled()
    const optimisticUpdater = props.applyScheduleUpdate.mock.calls[0]![0]!
    const optimisticResult = optimisticUpdater([SAMPLE, { ...SAMPLE, id: "unrelated" }])
    expect(optimisticResult[0]).toMatchObject({
      id: "l1",
      lesson_type: "lecture",
    })
    expect(optimisticResult[1]).toMatchObject({ id: "unrelated" })
    await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(1))
    // Dialog closed during the optimistic path.
    expect(screen.queryByText("schedule:dialog.editTitle")).not.toBeInTheDocument()
    expect(logError).not.toHaveBeenCalled()
  })

  it("builds every editable field when there is no opening lesson to compare with", () => {
    expect(buildLessonUpdatePayload(RESPONSE_ROW, "lecture")).toStrictEqual(RESPONSE_ROW_UPDATE)
    expect(buildLessonUpdatePayload(RESPONSE_ROW, "lecture", null)).toStrictEqual(
      RESPONSE_ROW_UPDATE
    )
  })

  it("leaves every untouched field out of the PATCH body", () => {
    expect(sent(buildLessonUpdatePayload(RESPONSE_ROW, "lecture", RESPONSE_ROW))).toStrictEqual({})
    // A field without a value shows as empty: typing and erasing changes nothing.
    expect(
      sent(
        buildLessonUpdatePayload({ ...RESPONSE_ROW, teacher: "", room: "" }, "lecture", {
          ...RESPONSE_ROW,
          teacher: null,
          room: null,
        })
      )
    ).toStrictEqual({})
    // The same wall time written back in another notation is no change.
    expect(
      sent(
        buildLessonUpdatePayload(
          { ...AWARE_ROW, start_time: "1970-01-05T09:00:00+00:00", end_time: "10:30" },
          "lecture",
          AWARE_ROW
        )
      )
    ).toStrictEqual({})
  })

  it.each([
    [{ subject: "Алгебра" }, { subject: "Алгебра" }],
    [{ teacher: "" }, { teacher: "" }],
    [{ room: null }, { room: null }],
    [{ lesson_type: "practice" }, { lesson_type: "practice" }],
    [{ start_time: "2026-01-15T08:30:00" }, { start_time: "2026-01-15T08:30:00" }],
    [{ end_time: "2026-01-15T11:00:00" }, { end_time: "2026-01-15T11:00:00" }],
    [{ parity: "odd" as const }, { parity: "odd" }],
  ])("sends only the changed field of %o", (change, expected) => {
    const edited = { ...RESPONSE_ROW, ...change }

    expect(
      sent(buildLessonUpdatePayload(edited, edited.lesson_type ?? "lecture", RESPONSE_ROW))
    ).toStrictEqual(expected)
  })

  it("changes the teacher's account only of a lesson that is being edited", () => {
    expect(createTeacherAccountUpdater("t-1", "Ada Lovelace")(null)).toBeNull()
    expect(createTeacherAccountUpdater(null)(SAMPLE)).toEqual({ ...SAMPLE, teacher_id: null })
  })

  it("sends the teacher's account only when it was changed", () => {
    const linked = { ...RESPONSE_ROW, teacher_id: "t-1" }
    expect(sent(buildLessonUpdatePayload(linked, "lecture", linked))).toStrictEqual({})
    expect(sent(buildLessonUpdatePayload(linked, "lecture", RESPONSE_ROW))).toStrictEqual({
      teacher_id: "t-1",
    })
    // Unlinking sends an explicit null.
    expect(sent(buildLessonUpdatePayload(RESPONSE_ROW, "lecture", linked))).toStrictEqual({
      teacher_id: null,
    })
  })

  it("saves a chosen account with its name, and a removal as null", async () => {
    const user = userEvent.setup()
    renderDialog(makeBaseProps(), { ...RESPONSE_ROW, teacher_id: "t-0" })

    await user.click(screen.getByText("choose-account"))
    expect(screen.getByTestId("teacher-account")).toHaveTextContent("t-1")
    expect(screen.getByLabelText("schedule:form.teacher")).toHaveValue("Ada Lovelace")
    await user.click(screen.getByText("remove-account"))
    expect(screen.getByLabelText("schedule:form.teacher")).toHaveValue("Ada Lovelace")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
    expect(patchedBody()).toStrictEqual({ teacher: "Ada Lovelace", teacher_id: null })
  })

  it("never sends the row id, created_at or lesson_type_display of the selected lesson", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props, RESPONSE_ROW)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
    expect((apiMocks.patch.mock.calls[0] as unknown[])[0]).toBe("/schedule/l2")
    expect(patchedBody()).toStrictEqual({})
    const [, payload] = apiMocks.patch.mock.calls[0] as unknown as [string, object]
    for (const field of ["id", "created_at", "lesson_type_display", "weekday", "group_id"]) {
      expect(payload).not.toHaveProperty(field)
    }
    await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(1))
    expect(logError).not.toHaveBeenCalled()
  })

  it("reverts the optimistic update and logs on PATCH failure", async () => {
    const user = userEvent.setup()
    apiMocks.patch.mockRejectedValueOnce(new Error("network"))
    const props = makeBaseProps()
    renderDialog(props)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() =>
      expect(logError).toHaveBeenCalledWith("Failed to update lesson", expect.any(Error))
    )
    // applyScheduleUpdate called twice: once for the optimistic write, once for the revert.
    await waitFor(() => expect(props.applyScheduleUpdate).toHaveBeenCalledTimes(2))
    const optimisticUpdater = props.applyScheduleUpdate.mock.calls[0]![0]!
    const rollbackUpdater = props.applyScheduleUpdate.mock.calls[1]![0]!
    expect(rollbackUpdater(optimisticUpdater(props.schedule))).toEqual(props.schedule)
    expect(props.refresh).not.toHaveBeenCalled()
  })

  it("refetches as soon as a failed save finds its receipt out of date", async () => {
    const user = userEvent.setup()
    apiMocks.patch.mockImplementationOnce(() => Promise.reject(new Error("offline")))
    const invalidate = vi.fn().mockResolvedValue(undefined)

    renderDialog({
      ...makeBaseProps(),
      applyScheduleUpdate: vi.fn((updater: (previous: Lesson[]) => Lesson[]) => ({
        schedule: updater([SAMPLE]),
        isCurrent: () => false,
        invalidate,
      })),
    })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await act(async () => {})

    expect(invalidate).toHaveBeenCalledOnce()
  })

  it("invalidates a fetched receipt instead of rolling back its confirmed value", async () => {
    const user = userEvent.setup()
    let rejectPatch!: (error: Error) => void
    apiMocks.patch.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPatch = reject
        })
    )
    const invalidate = vi.fn().mockResolvedValue(undefined)
    const applyScheduleUpdate = vi.fn((updater: (previous: Lesson[]) => Lesson[]) => ({
      schedule: updater([SAMPLE]),
      isCurrent: () => false,
      invalidate,
    }))
    const props = {
      ...makeBaseProps(),
      applyScheduleUpdate,
    }
    renderDialog(props)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
    rejectPatch(new Error("acknowledgement lost after refresh"))

    await waitFor(() => expect(invalidate).toHaveBeenCalledOnce())
    expect(props.applyScheduleUpdate).toHaveBeenCalledOnce()
    expect(logError).toHaveBeenCalledWith("Failed to update lesson", expect.any(Error))
  })

  it("rolls back this edit without replacing unrelated newer cache data", async () => {
    const user = userEvent.setup()
    let rejectPatch!: (error: Error) => void
    apiMocks.patch.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPatch = reject
        })
    )
    const unrelated = {
      ...SAMPLE,
      id: "unrelated",
      subject: "Original unrelated",
    }
    const removed = { ...SAMPLE, id: "removed" }
    const added = { ...SAMPLE, id: "added", subject: "Newer lesson" }
    const cache = { current: [SAMPLE, unrelated, removed] }
    const applyScheduleUpdate = vi.fn((updater: (previous: Lesson[]) => Lesson[]) => {
      cache.current = updater(cache.current)
      return cache.current
    })
    const props = {
      ...makeBaseProps(),
      schedule: cache.current,
      applyScheduleUpdate,
    }
    renderDialog(props)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))

    cache.current = [cache.current[0]!, { ...unrelated, subject: "Newer unrelated value" }, added]
    rejectPatch(new Error("network"))
    await waitFor(() =>
      expect(logError).toHaveBeenCalledWith("Failed to update lesson", expect.any(Error))
    )

    expect(cache.current).toEqual([
      SAMPLE,
      { ...unrelated, subject: "Newer unrelated value" },
      added,
    ])
  })

  it("does not roll back a same-lesson value replaced while the PATCH was pending", async () => {
    const user = userEvent.setup()
    let rejectPatch!: (error: Error) => void
    apiMocks.patch.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPatch = reject
        })
    )
    const unrelated = { ...SAMPLE, id: "unrelated" }
    const cache = { current: [SAMPLE, unrelated] }
    const applyScheduleUpdate = vi.fn((updater: (previous: Lesson[]) => Lesson[]) => {
      cache.current = updater(cache.current)
      return cache.current
    })
    const props = {
      ...makeBaseProps(),
      schedule: cache.current,
      applyScheduleUpdate,
    }
    renderDialog(props)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))

    cache.current = [{ ...cache.current[0]!, subject: "Authoritative newer subject" }, unrelated]
    rejectPatch(new Error("network"))
    await waitFor(() =>
      expect(logError).toHaveBeenCalledWith("Failed to update lesson", expect.any(Error))
    )

    expect(cache.current[0]).toMatchObject({
      id: SAMPLE.id,
      subject: "Authoritative newer subject",
    })
  })

  it("does not resurrect a same-lesson deletion made while the PATCH was pending", async () => {
    const user = userEvent.setup()
    let rejectPatch!: (error: Error) => void
    apiMocks.patch.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPatch = reject
        })
    )
    const unrelated = { ...SAMPLE, id: "unrelated" }
    const cache = { current: [SAMPLE, unrelated] }
    const applyScheduleUpdate = vi.fn((updater: (previous: Lesson[]) => Lesson[]) => {
      cache.current = updater(cache.current)
      return cache.current
    })
    const props = {
      ...makeBaseProps(),
      schedule: cache.current,
      applyScheduleUpdate,
    }
    renderDialog(props)

    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))

    cache.current = cache.current.filter((lesson) => lesson.id !== SAMPLE.id)
    rejectPatch(new Error("network"))
    await waitFor(() =>
      expect(logError).toHaveBeenCalledWith("Failed to update lesson", expect.any(Error))
    )

    expect(cache.current).toEqual([unrelated])
  })

  it("exposes the visible lesson type and week labels as Select accessible names", () => {
    renderDialog(makeBaseProps())

    expect(screen.getByRole("combobox", { name: "schedule:form.lessonType" })).toBeInTheDocument()
    expect(screen.getByRole("combobox", { name: "schedule:form.week" })).toBeInTheDocument()
  })

  it("submits via form Enter (handleSubmit preventDefault path)", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props)

    const subject = screen.getByDisplayValue("Линейная алгебра")
    subject.focus()
    await user.keyboard("{Enter}")

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
  })

  it("does not render the form body when there is no selected lesson", () => {
    // Render the dialog WITHOUT opening it — editLesson stays null, fields absent.
    const props = makeBaseProps()
    render(
      <SchedulePageProvider>
        <EditLessonDialog {...props} />
      </SchedulePageProvider>
    )
    expect(screen.queryByText("schedule:dialog.editTitle")).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue("Линейная алгебра")).not.toBeInTheDocument()
  })

  it("does not submit an invalid edit form", () => {
    renderDialog(makeBaseProps())
    fireEvent.change(screen.getByLabelText("schedule:form.subject"), {
      target: { value: "" },
    })

    fireEvent.submit(screen.getByRole("button", { name: "common:buttons.save" }).closest("form")!)

    expect(apiMocks.patch).not.toHaveBeenCalled()
  })

  it.each([
    ["start_time", "bare", SAMPLE],
    ["end_time", "bare", SAMPLE],
    ["start_time", "ISO", ISO_SAMPLE],
    ["end_time", "ISO", ISO_SAMPLE],
  ] as const)("rejects cleared %s in a %s lesson", (field, _format, lesson) => {
    const now = new Date("2026-02-03T12:00:00.000Z")
    const original = { ...lesson }
    const expectedDate = getLessonDatePart(lesson[field], now)
    const restoredTime = field === "start_time" ? "08:30" : "11:30"
    expect(isEditLessonFormValid(lesson)).toBe(true)
    const cleared = updateLessonTimeField(lesson, field, "", now)
    expect(isEditLessonFormValid(cleared)).toBe(false)
    expect(lesson).toEqual(original)
    const restored = updateLessonTimeField(cleared, field, restoredTime, now)
    expect(isEditLessonFormValid(restored)).toBe(true)
    expect(restored[field]).toBe(`${expectedDate}T${restoredTime}:00`)
  })

  it.each([
    ["start_time", "bare", SAMPLE],
    ["end_time", "bare", SAMPLE],
    ["start_time", "ISO", ISO_SAMPLE],
    ["end_time", "ISO", ISO_SAMPLE],
  ] as const)("blocks cleared %s and preserves %s date", async (field, _format, lesson) => {
    const props = makeBaseProps()
    renderDialog(props, lesson)
    const label = field === "start_time" ? "schedule:form.startTime" : "schedule:form.endTime"
    const input = screen.getByLabelText(label)
    const save = screen.getByRole("button", { name: "common:buttons.save" })
    const form = save.closest("form")
    if (!form) throw new Error("Edit form is missing")
    const restoredTime = field === "start_time" ? "08:30" : "11:30"
    expect(save).toBeEnabled()

    fireEvent.change(input, { target: { value: "" } })
    expect(input).toHaveValue("")
    expect(save).toBeDisabled()
    fireEvent.submit(form)
    expect(apiMocks.patch).not.toHaveBeenCalled()
    expect(props.applyScheduleUpdate).not.toHaveBeenCalled()
    expect(props.refresh).not.toHaveBeenCalled()
    expect(screen.getByText("schedule:dialog.editTitle")).toBeInTheDocument()

    fireEvent.change(input, { target: { value: restoredTime } })
    expect(input).toHaveValue(restoredTime)
    expect(save).toBeEnabled()
    fireEvent.submit(form)
    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
    expect(apiMocks.patch).toHaveBeenCalledWith(
      `/schedule/${lesson.id}`,
      expect.objectContaining({
        [field]: lesson[field]?.includes("T")
          ? `2026-01-15T${restoredTime}:00`
          : expect.stringMatching(field === "start_time" ? /T08:30:00$/ : /T11:30:00$/),
      })
    )
  })

  it("keeps the zone suffix of the time it replaces", () => {
    const now = new Date("2026-02-03T12:00:00.000Z")
    expect(getLessonTimeZoneSuffix("1970-01-05T09:00:00Z")).toBe("Z")
    expect(getLessonTimeZoneSuffix("1970-01-05T09:00:00+03:00")).toBe("+03:00")
    expect(getLessonTimeZoneSuffix("1970-01-05T09:00:00-05:00")).toBe("-05:00")
    expect(getLessonTimeZoneSuffix("2026-01-15T09:00:00")).toBe("")
    expect(getLessonTimeZoneSuffix("09:00")).toBe("")
    expect(getLessonTimeZoneSuffix(null)).toBe("")
    expect(updateLessonTimeField(AWARE_ROW, "start_time", "08:30", now).start_time).toBe(
      "1970-01-05T08:30:00Z"
    )
    expect(
      updateLessonTimeField(
        { ...AWARE_ROW, end_time: "1970-01-05T10:30:00+03:00" },
        "end_time",
        "11:00",
        now
      ).end_time
    ).toBe("1970-01-05T11:00:00+03:00")
  })

  it.each([
    ["start_time", "schedule:form.startTime", "08:30"],
    ["end_time", "schedule:form.endTime", "11:00"],
  ] as const)("sends only the edited %s, timezone-aware", async (field, label, value) => {
    renderDialog(makeBaseProps(), AWARE_ROW)
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
    fireEvent.submit(screen.getByRole("button", { name: "common:buttons.save" }).closest("form")!)

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledTimes(1))
    expect((apiMocks.patch.mock.calls[0] as unknown[])[0]).toBe(`/schedule/${AWARE_ROW.id}`)
    expect(patchedBody()).toStrictEqual({ [field]: `1970-01-05T${value}:00Z` })
  })
})
