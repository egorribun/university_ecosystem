import { useEffect, type ReactNode } from "react"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi, beforeEach } from "vitest"

const apiMocks = vi.hoisted(() => ({
  post: vi.fn(() => Promise.resolve({ data: {} })),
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
    default: { post: apiMocks.post },
  }
})
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: translationMocks.useTranslation,
}))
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
      <button type="button" onClick={() => onChange("t-2", "")}>
        choose-unnamed-account
      </button>
    </>
  ),
}))

import {
  AddLessonDialog,
  recurringLessonDateTime,
  createAddLessonChoiceUpdater,
  createAddLessonFieldUpdater,
  isAddLessonFormValid,
  resolveBackendLessonType,
  resetAddLessonTextFields,
  updateAddLessonChoice,
  updateAddLessonField,
} from "@/components/schedule/dialogs/AddLessonDialog"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import type { LessonTypeConfig } from "@/components/schedule/scheduleUtils"
import { logError } from "@/app/logger"

const LESSON_TYPE_OPTIONS = [
  { value: "lecture", label: "Лекция" },
  { value: "practice", label: "Практика" },
]

const LESSON_TYPE_CONFIGS: LessonTypeConfig[] = [
  {
    id: "lecture",
    backend: ["LECTURE", "lec"],
    label: "Лекция",
    color: "#111",
  },
  { id: "practice", backend: ["PRACTICE"], label: "Практика", color: "#222" },
  // Config with an empty backend array — exercises the `?? addFields.lessonType`
  // fallback in the backend-type resolver.
  { id: "seminar", backend: [], label: "Семинар", color: "#333" },
]

function makeBaseProps(overrides: Partial<Parameters<typeof AddLessonDialog>[0]> = {}) {
  return {
    selectedGroupId: "g1" as string | null,
    defaultLessonType: "lecture",
    lessonTypeOptions: LESSON_TYPE_OPTIONS,
    lessonTypeConfigs: LESSON_TYPE_CONFIGS,
    refresh: vi.fn(),
    ...overrides,
  }
}

/**
 * Opens the "add" dialog and seeds `addDay` so the submit path is reachable.
 * Pass `addDay = null` to exercise the early-return guard in `handleAddLesson`.
 */
function OpenAddHarness({
  addDay = "monday",
  children,
}: {
  addDay?: string | null
  children: ReactNode
}) {
  const { openDialog, setAddDay } = useSchedulePage()
  useEffect(() => {
    openDialog("add")
    setAddDay(addDay)
  }, [openDialog, setAddDay, addDay])
  return <>{children}</>
}

function renderDialog(
  props: ReturnType<typeof makeBaseProps> = makeBaseProps(),
  addDay: string | null = "monday"
) {
  return render(
    <SchedulePageProvider>
      <OpenAddHarness addDay={addDay}>
        <AddLessonDialog {...props} />
      </OpenAddHarness>
    </SchedulePageProvider>
  )
}

function AddSessionControls() {
  const { closeDialog, openDialog, setAddDay, snackbarMessage, snackbarSeverity } =
    useSchedulePage()
  return (
    <>
      <button type="button" onClick={closeDialog}>
        close-add-session
      </button>
      <button
        type="button"
        onClick={() => {
          setAddDay("monday")
          openDialog("add")
        }}
      >
        open-new-add-session
      </button>
      <output data-testid="schedule-feedback">
        {snackbarMessage ? `${snackbarMessage}|${snackbarSeverity}` : ""}
      </output>
    </>
  )
}

function renderDialogWithSessionControls(
  props: ReturnType<typeof makeBaseProps> = makeBaseProps()
) {
  return render(
    <SchedulePageProvider>
      <OpenAddHarness>
        <>
          <AddSessionControls />
          <AddLessonDialog {...props} />
        </>
      </OpenAddHarness>
    </SchedulePageProvider>
  )
}

/** Fills the 3 required fields so `isFormValid` becomes true. */
function fillRequiredFields() {
  fireEvent.change(screen.getByLabelText("schedule:form.subject"), {
    target: { value: "Линейная алгебра" },
  })
  fireEvent.change(screen.getByLabelText("schedule:form.startTime"), {
    target: { value: "09:00" },
  })
  fireEvent.change(screen.getByLabelText("schedule:form.endTime"), {
    target: { value: "10:30" },
  })
}

describe("AddLessonDialog teacher account", () => {
  beforeEach(() => {
    apiMocks.post.mockClear()
    apiMocks.post.mockResolvedValue({ data: {} })
  })

  it("posts the chosen account and fills the teacher's name with it", async () => {
    renderDialog()
    fillRequiredFields()
    fireEvent.click(screen.getByText("choose-account"))
    expect(screen.getByLabelText("schedule:form.teacher")).toHaveValue("Ada Lovelace")

    // An account without a name leaves the typed one.
    fireEvent.click(screen.getByText("choose-unnamed-account"))
    expect(screen.getByLabelText("schedule:form.teacher")).toHaveValue("Ada Lovelace")
    fireEvent.click(screen.getByText("schedule:buttons.add"))

    await waitFor(() =>
      expect(apiMocks.post).toHaveBeenCalledWith(
        "/schedule",
        expect.objectContaining({ teacher: "Ada Lovelace", teacher_id: "t-2" })
      )
    )
  })

  it("posts no account field when none was chosen", async () => {
    renderDialog()
    fillRequiredFields()
    fireEvent.click(screen.getByText("schedule:buttons.add"))

    await waitFor(() => expect(apiMocks.post).toHaveBeenCalled())
    expect(apiMocks.post.mock.calls[0]).not.toEqual([
      "/schedule",
      expect.objectContaining({ teacher_id: expect.anything() }),
    ])
  })
})

describe("AddLessonDialog", () => {
  beforeEach(() => {
    apiMocks.post.mockClear()
    apiMocks.post.mockResolvedValue({ data: {} })
    vi.mocked(logError).mockClear()
    translationMocks.useTranslation.mockClear()
  })

  it("validates every required field independently", () => {
    const valid = {
      subject: " Algebra ",
      startTime: "09:00",
      endTime: "10:30",
    }
    expect(isAddLessonFormValid(valid)).toBe(true)
    expect(isAddLessonFormValid({ ...valid, subject: "   " })).toBe(false)
    expect(isAddLessonFormValid({ ...valid, startTime: "" })).toBe(false)
    expect(isAddLessonFormValid({ ...valid, endTime: "" })).toBe(false)
  })

  it("resolves configured, empty-backend, and unknown lesson types", () => {
    expect(resolveBackendLessonType("lecture", LESSON_TYPE_CONFIGS)).toBe("LECTURE")
    expect(resolveBackendLessonType("seminar", LESSON_TYPE_CONFIGS)).toBe("seminar")
    expect(resolveBackendLessonType("unknown", LESSON_TYPE_CONFIGS)).toBe("unknown")
  })

  it("keeps text-field updates and post-submit reset immutable", () => {
    const fields = {
      subject: "Subject",
      teacher: "Teacher",
      room: "Room",
      lessonType: "lecture",
      startTime: "09:00",
      endTime: "10:30",
      parity: "both" as const,
    }
    expect(updateAddLessonField(fields, "teacher", "New Teacher")).toEqual({
      ...fields,
      teacher: "New Teacher",
    })
    expect(fields.teacher).toBe("Teacher")
    expect(resetAddLessonTextFields(fields)).toEqual({
      teacherId: null,
      ...fields,
      subject: "",
      teacher: "",
      room: "",
    })
    expect(fields.subject).toBe("Subject")
    expect(createAddLessonFieldUpdater("room", "B-202")(fields).room).toBe("B-202")
    expect(updateAddLessonChoice(fields, "lessonType", "practice").lessonType).toBe("practice")
    expect(createAddLessonChoiceUpdater("parity", "odd")(fields).parity).toBe("odd")
  })

  it("renders the add form when the 'add' dialog is active", () => {
    renderDialog()
    expect(translationMocks.useTranslation).toHaveBeenCalledWith(["schedule", "common"])
    expect(screen.getByText("schedule:dialog.addTitle")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "schedule:buttons.add" })).toBeInTheDocument()
  })

  it("disables the submit button until all required fields are filled (isFormValid)", () => {
    renderDialog()
    const submit = screen.getByRole("button", { name: "schedule:buttons.add" })
    expect(submit).toBeDisabled()

    fillRequiredFields()
    expect(submit).toBeEnabled()
  })

  it("keeps submit disabled when only some required fields are filled", () => {
    renderDialog()
    fireEvent.change(screen.getByLabelText("schedule:form.subject"), {
      target: { value: "X" },
    })
    // start/end times still empty.
    expect(screen.getByRole("button", { name: "schedule:buttons.add" })).toBeDisabled()
    fireEvent.submit(screen.getByRole("button", { name: "schedule:buttons.add" }).closest("form")!)
    expect(apiMocks.post).not.toHaveBeenCalled()
  })

  it("submits successfully: posts mapped payload, success snackbar, refresh, close", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))
    expect(apiMocks.post).toHaveBeenCalledWith(
      "/schedule",
      expect.objectContaining({
        subject: "Линейная алгебра",
        teacher: "",
        room: "",
        // lecture config -> backend[0] = "LECTURE"
        lesson_type: "LECTURE",
        start_time: "1970-01-05T09:00:00",
        end_time: "1970-01-05T10:30:00",
        weekday: "monday",
        parity: "both",
        group_id: "g1",
      })
    )
    await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(1))
    // Dialog closed on success.
    expect(screen.queryByText("schedule:dialog.addTitle")).not.toBeInTheDocument()
    expect(logError).not.toHaveBeenCalled()
  })

  it("includes edited teacher and room values in the submitted payload", async () => {
    const user = userEvent.setup()
    renderDialog(makeBaseProps())
    fillRequiredFields()
    fireEvent.change(screen.getByLabelText("schedule:form.teacher"), {
      target: { value: "Dr. Ada" },
    })
    fireEvent.change(screen.getByLabelText("schedule:form.room"), {
      target: { value: "A-101" },
    })
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))
    expect(apiMocks.post).toHaveBeenCalledWith(
      "/schedule",
      expect.objectContaining({ teacher: "Dr. Ada", room: "A-101" })
    )
  })

  it("submits selected lesson type and parity values", async () => {
    const user = userEvent.setup()
    renderDialog(makeBaseProps())
    fillRequiredFields()

    const [lessonType, parity] = screen.getAllByRole("combobox")
    await user.click(lessonType!)
    await user.click(await screen.findByRole("option", { name: "Практика" }))
    await user.click(parity!)
    await user.click(await screen.findByRole("option", { name: "schedule:week.odd" }))
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    await waitFor(() =>
      expect(apiMocks.post).toHaveBeenCalledWith(
        "/schedule",
        expect.objectContaining({ lesson_type: "PRACTICE", parity: "odd" })
      )
    )
  })

  it("falls back to addFields.lessonType when the matched config has an empty backend array", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps({
      defaultLessonType: "seminar",
      lessonTypeOptions: [...LESSON_TYPE_OPTIONS, { value: "seminar", label: "Семинар" }],
    })
    renderDialog(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))
    // seminar config has backend: [] -> resolver falls back to the id itself.
    expect(apiMocks.post).toHaveBeenCalledWith(
      "/schedule",
      expect.objectContaining({ lesson_type: "seminar" })
    )
  })

  it("uses the raw lessonType when no config matches", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps({
      defaultLessonType: "unknown-type",
      lessonTypeOptions: [...LESSON_TYPE_OPTIONS, { value: "unknown-type", label: "Unknown" }],
    })
    renderDialog(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))
    expect(apiMocks.post).toHaveBeenCalledWith(
      "/schedule",
      expect.objectContaining({ lesson_type: "unknown-type" })
    )
  })

  it("shows the error snackbar and logs when the POST fails", async () => {
    const user = userEvent.setup()
    apiMocks.post.mockRejectedValueOnce(new Error("network"))
    const props = makeBaseProps()
    renderDialog(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    await waitFor(() =>
      expect(logError).toHaveBeenCalledWith("Failed to add lesson", expect.any(Error))
    )
    // Refresh not fired on failure; dialog stays open.
    expect(props.refresh).not.toHaveBeenCalled()
    expect(screen.getByText("schedule:dialog.addTitle")).toBeInTheDocument()
  })

  it("does not submit twice while the first request is pending", async () => {
    const user = userEvent.setup()
    let resolveRequest!: () => void
    apiMocks.post.mockImplementationOnce(
      () => new Promise((resolve) => (resolveRequest = () => resolve({ data: {} })))
    )
    const props = makeBaseProps()
    renderDialog(props)
    fillRequiredFields()

    const form = screen.getByRole("button", { name: "schedule:buttons.add" }).closest("form")!
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))

    fireEvent.submit(form)
    expect(apiMocks.post).toHaveBeenCalledTimes(1)
    resolveRequest()
    await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(1))
  })

  it("allows a reopened add session to submit while the previous request is pending", async () => {
    const user = userEvent.setup()
    let resolvePreviousRequest!: () => void
    apiMocks.post.mockImplementationOnce(
      () => new Promise((resolve) => (resolvePreviousRequest = () => resolve({ data: {} })))
    )
    const props = makeBaseProps()
    renderDialogWithSessionControls(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))
    await user.click(screen.getByRole("button", { name: "open-new-add-session" }))
    fillRequiredFields()
    expect(screen.getByRole("button", { name: "schedule:buttons.add" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(2))
    resolvePreviousRequest()
    await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(2))
  })

  it("keeps a newer add draft open when an earlier request succeeds late", async () => {
    const user = userEvent.setup()
    let resolveRequest!: () => void
    apiMocks.post.mockImplementationOnce(
      () => new Promise((resolve) => (resolveRequest = () => resolve({ data: {} })))
    )
    const props = makeBaseProps()
    renderDialogWithSessionControls(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))
    await user.click(screen.getByRole("button", { name: "open-new-add-session" }))
    fillRequiredFields()
    fireEvent.change(screen.getByLabelText("schedule:form.subject"), {
      target: { value: "New editor draft" },
    })
    resolveRequest()
    await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(1))

    expect(screen.getByRole("dialog", { name: "schedule:dialog.addTitle" })).toBeInTheDocument()
    expect(screen.getByLabelText("schedule:form.subject")).toHaveValue("New editor draft")
    expect(screen.getByTestId("schedule-feedback")).toHaveTextContent("schedule:snackbar.added")
  })

  it("does not surface an earlier request failure in a reopened add session", async () => {
    const user = userEvent.setup()
    let rejectRequest!: (error: Error) => void
    apiMocks.post.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRequest = reject
        })
    )
    const props = makeBaseProps()
    renderDialogWithSessionControls(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))
    await user.click(screen.getByRole("button", { name: "open-new-add-session" }))
    fillRequiredFields()
    fireEvent.change(screen.getByLabelText("schedule:form.subject"), {
      target: { value: "New editor draft" },
    })
    rejectRequest(new Error("offline"))
    await waitFor(() =>
      expect(logError).toHaveBeenCalledWith("Failed to add lesson", expect.any(Error))
    )

    expect(screen.getByRole("dialog", { name: "schedule:dialog.addTitle" })).toBeInTheDocument()
    expect(screen.getByLabelText("schedule:form.subject")).toHaveValue("New editor draft")
    expect(screen.getByTestId("schedule-feedback")).toBeEmptyDOMElement()
    expect(props.refresh).not.toHaveBeenCalled()
  })

  it("keeps normal success closure and partial text reset for its own session", async () => {
    const user = userEvent.setup()
    renderDialogWithSessionControls()

    fillRequiredFields()
    fireEvent.change(screen.getByLabelText("schedule:form.teacher"), {
      target: { value: "Иванова Е.А." },
    })
    fireEvent.change(screen.getByLabelText("schedule:form.room"), {
      target: { value: "ГУК-305" },
    })
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    await waitFor(() =>
      expect(screen.queryByText("schedule:dialog.addTitle")).not.toBeInTheDocument()
    )
    await user.click(screen.getByRole("button", { name: "open-new-add-session" }))

    expect(screen.getByLabelText("schedule:form.subject")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.teacher")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.room")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.startTime")).toHaveValue("09:00")
    expect(screen.getByLabelText("schedule:form.endTime")).toHaveValue("10:30")
  })

  it("does not submit when selectedGroupId is null (early-return guard)", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps({ selectedGroupId: null })
    renderDialog(props)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    // handleAddLesson returns early -> no POST.
    expect(apiMocks.post).not.toHaveBeenCalled()
  })

  it("does not submit when addDay is null (early-return guard)", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props, null)

    fillRequiredFields()
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    expect(apiMocks.post).not.toHaveBeenCalled()
  })

  it("submits via form Enter and resets the text fields after success", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps()
    renderDialog(props)

    fillRequiredFields()
    // also fill teacher/room so the reset is observable
    fireEvent.change(screen.getByLabelText("schedule:form.teacher"), {
      target: { value: "Иванова Е.А." },
    })
    fireEvent.change(screen.getByLabelText("schedule:form.room"), {
      target: { value: "ГУК-305" },
    })

    screen.getByLabelText("schedule:form.subject").focus()
    await user.keyboard("{Enter}")

    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1))
    // After a successful add the dialog closes; the text fields are reset in state.
    expect(screen.queryByText("schedule:dialog.addTitle")).not.toBeInTheDocument()
  })

  it("does not render the form when the 'add' dialog is not active", () => {
    render(
      <SchedulePageProvider>
        <AddLessonDialog {...makeBaseProps()} />
      </SchedulePageProvider>
    )
    expect(screen.queryByText("schedule:dialog.addTitle")).not.toBeInTheDocument()
  })

  it("resets lessonType to the new defaultLessonType when current type is no longer valid (sync effect)", () => {
    const props = makeBaseProps()
    const { rerender } = renderDialog(props)

    // Re-render with a different defaultLessonType + an options list that no
    // longer contains the current "lecture" value -> effect resets to default.
    const nextProps = makeBaseProps({
      defaultLessonType: "practice",
      lessonTypeOptions: [{ value: "practice", label: "Практика" }],
    })
    rerender(
      <SchedulePageProvider>
        <OpenAddHarness addDay="monday">
          <AddLessonDialog {...nextProps} />
        </OpenAddHarness>
      </SchedulePageProvider>
    )

    // The lesson-type select now reflects the new default's label.
    const comboboxes = screen.getAllByRole("combobox")
    expect(comboboxes[0]!).toHaveTextContent("Практика")
  })

  it("keeps the current lessonType when it is still valid after a prop change (sync effect no-op)", () => {
    const props = makeBaseProps()
    const { rerender } = renderDialog(props)

    // defaultLessonType changes but "lecture" is still a valid option -> effect
    // returns prev unchanged.
    const nextProps = makeBaseProps({ defaultLessonType: "practice" })
    rerender(
      <SchedulePageProvider>
        <OpenAddHarness addDay="monday">
          <AddLessonDialog {...nextProps} />
        </OpenAddHarness>
      </SchedulePageProvider>
    )

    const comboboxes = screen.getAllByRole("combobox")
    expect(comboboxes[0]!).toHaveTextContent("Лекция")
  })

  it("does nothing in the sync effect when defaultLessonType is empty", () => {
    const props = makeBaseProps({ defaultLessonType: "" })
    renderDialog(props)
    // Empty default -> effect returns early; dialog still renders.
    expect(screen.getByText("schedule:dialog.addTitle")).toBeInTheDocument()
  })

  it("closes the dialog via the cancel button", async () => {
    const user = userEvent.setup()
    renderDialog()
    expect(screen.getByText("schedule:dialog.addTitle")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByText("schedule:dialog.addTitle")).not.toBeInTheDocument()
  })

  it("names the add dialog from its visible title", () => {
    renderDialog()

    expect(screen.getByRole("dialog", { name: "schedule:dialog.addTitle" })).toBeInTheDocument()
  })

  it("exposes the visible lesson type and week labels as Select accessible names", () => {
    renderDialog()

    expect(screen.getByRole("combobox", { name: "schedule:form.lessonType" })).toBeInTheDocument()
    expect(screen.getByRole("combobox", { name: "schedule:form.week" })).toBeInTheDocument()
  })

  it("rejects inverted/equal time ranges and resets draft on cancel or day switch", async () => {
    const user = userEvent.setup()
    expect(isAddLessonFormValid({ subject: "Math", startTime: "10:30", endTime: "09:00" })).toBe(
      false
    )
    expect(isAddLessonFormValid({ subject: "Math", startTime: "09:00", endTime: "09:00" })).toBe(
      false
    )

    renderDialogWithSessionControls()
    fillRequiredFields()
    fireEvent.change(screen.getByLabelText("schedule:form.startTime"), {
      target: { value: "12:00" },
    })
    fireEvent.change(screen.getByLabelText("schedule:form.endTime"), {
      target: { value: "11:00" },
    })
    expect(screen.getByRole("button", { name: "schedule:buttons.add" })).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent("schedule:form.invalidTimeRange")

    // Cancel and reopen -> stale draft fields must be cleared.
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(
      screen.getByRole("alertdialog", { name: "common:dialogs.unsavedChanges.title" })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))
    expect(
      screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "open-new-add-session" }))
    expect(screen.getByLabelText("schedule:form.subject")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.startTime")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.endTime")).toHaveValue("")
  })

  it("resets the add draft when addDay changes", () => {
    const props = makeBaseProps()
    const { rerender } = renderDialog(props, "monday")
    fillRequiredFields()
    expect(screen.getByLabelText("schedule:form.subject")).toHaveValue("Линейная алгебра")

    rerender(
      <SchedulePageProvider>
        <OpenAddHarness addDay="tuesday">
          <AddLessonDialog {...props} />
        </OpenAddHarness>
      </SchedulePageProvider>
    )
    expect(screen.getByLabelText("schedule:form.subject")).toHaveValue("")
    expect(screen.getByLabelText("schedule:form.startTime")).toHaveValue("")
  })
})

describe("recurring lesson datetime contract", () => {
  it.each(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"])(
    "uses a valid reference date for %s",
    (weekday) => {
      const index = [
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
      ].indexOf(weekday)
      const value = recurringLessonDateTime(weekday, "09:15")
      expect(value).toBe(`1970-01-${String(5 + index).padStart(2, "0")}T09:15:00`)
      expect(new Date(`${value}Z`).getUTCDay()).toBe((index + 1) % 7)
    }
  )
  it.each([
    ["unknown", "09:00"],
    ["monday", "24:00"],
    ["tuesday", "09:60"],
  ])("rejects invalid weekday/time %s %s", (day, time) => {
    expect(() => recurringLessonDateTime(day, time)).toThrow("Invalid recurring lesson time")
  })
})
