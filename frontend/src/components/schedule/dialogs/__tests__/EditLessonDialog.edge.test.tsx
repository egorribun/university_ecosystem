import { useEffect, type ReactNode } from "react"
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import api from "@/api/client"
import * as logger from "@/app/logger"
import {
  EditLessonDialog,
  getLessonTimeZoneSuffix,
  isEditLessonFormValid,
} from "@/components/schedule/dialogs/EditLessonDialog"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

function createLazyI18n() {
  const bundles: Record<string, Record<string, Record<string, unknown>>> = {
    en: {
      schedule: enSchedule,
      common: enCommon,
    },
  }
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      const resource = bundles[language]?.[namespace]
      if (resource) {
        callback(null, resource)
      } else {
        callback(new Error(`Missing namespace ${language}/${namespace}`), false)
      }
    },
  }
  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

const FIRST_LESSON: Lesson = {
  id: "lesson-1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Dr. Ivanova",
  room: "A-101",
  lesson_type: "lecture",
  group_id: "group-1",
}

const SECOND_LESSON: Lesson = {
  id: "lesson-2",
  weekday: "tuesday",
  parity: "even",
  start_time: "11:00",
  end_time: "12:30",
  subject: "Quantum Mechanics",
  teacher: "Prof. Smirnov",
  room: "B-202",
  lesson_type: "practice",
  group_id: "group-1",
}

function makeDialogProps(
  overrides: Partial<Parameters<typeof EditLessonDialog>[0]> = {}
): Parameters<typeof EditLessonDialog>[0] {
  return {
    schedule: [FIRST_LESSON, SECOND_LESSON],
    lessonTypeOptions: [
      { value: "lecture", label: "Lecture" },
      { value: "practice", label: "Practice" },
    ],
    toBackendLessonType: (val?: string | null) => val ?? "lecture",
    applyScheduleUpdate: vi.fn((updater: (prev: Lesson[]) => Lesson[]) =>
      updater([FIRST_LESSON, SECOND_LESSON])
    ),
    refresh: vi.fn(),
    ...overrides,
  }
}

function OpenEditOnMount({ lesson, children }: { lesson: Lesson; children: ReactNode }) {
  const { openDialog } = useSchedulePage()
  useEffect(() => {
    openDialog("edit", lesson)
  }, [openDialog, lesson])
  return <>{children}</>
}

function DialogControls({ lesson }: { lesson: Lesson }) {
  const { openDialog, closeDialog } = useSchedulePage()
  return (
    <div>
      <button type="button" onClick={() => openDialog("edit", lesson)}>
        Open with lesson
      </button>
      <button type="button" onClick={() => openDialog("edit")}>
        Open without lesson
      </button>
      <button type="button" onClick={closeDialog}>
        Close externally
      </button>
    </div>
  )
}

function SnackbarProbe() {
  const { snackbarMessage, snackbarSeverity } = useSchedulePage()
  return snackbarMessage ? (
    <div role={snackbarSeverity === "error" ? "alert" : "status"}>{snackbarMessage}</div>
  ) : null
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("EditLessonDialog edge behaviors", () => {
  it("accepts 20:00-23:59 times and rejects hours 24 and above", () => {
    expect(
      isEditLessonFormValid({
        subject: "Evening Seminar",
        start_time: "20:00",
        end_time: "23:59",
      })
    ).toBe(true)
    expect(
      isEditLessonFormValid({
        subject: "Invalid Hour",
        start_time: "24:00",
        end_time: "25:00",
      })
    ).toBe(false)
    expect(
      isEditLessonFormValid({
        subject: "Overflow End",
        start_time: "20:00",
        end_time: "24:00",
      })
    ).toBe(false)
  })

  it("extracts timezone suffixes only from ISO strings with T and an end-anchored offset", () => {
    expect(getLessonTimeZoneSuffix("09:00Z")).toBe("")
    expect(getLessonTimeZoneSuffix("09:00+03:00")).toBe("")
    expect(getLessonTimeZoneSuffix("2026-01-15T09:00:00Z-extra")).toBe("")
    expect(getLessonTimeZoneSuffix("2026-01-15T09:00:00+03:00.000")).toBe("")
    expect(getLessonTimeZoneSuffix("2026-01-15T09:00:00Z")).toBe("Z")
    expect(getLessonTimeZoneSuffix("2026-01-15T09:00:00+03:00")).toBe("+03:00")
  })

  it("exposes localized dialog description, omits empty error elements, and matches empty-id lesson types", () => {
    const i18n = createLazyI18n()
    const lessonWithoutType: Lesson = { ...FIRST_LESSON, lesson_type: null }
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenEditOnMount lesson={lessonWithoutType}>
            <EditLessonDialog
              {...makeDialogProps({
                lessonTypeOptions: [
                  { value: "", label: "Unspecified" },
                  { value: "lecture", label: "Lecture" },
                ],
              })}
            />
          </OpenEditOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const dialog = screen.getByRole("dialog", { name: "Edit lesson" })
    expect(dialog).toHaveAccessibleDescription("Update the lesson details and schedule.")

    const form = screen.getByRole("button", { name: "Save" }).closest("form")
    expect(form).not.toBeNull()
    expect(form!.querySelectorAll("p")).toHaveLength(0)

    const lessonTypeSelect = screen.getByRole("combobox", { name: "Lesson type" })
    expect(lessonTypeSelect).toHaveTextContent("Unspecified")
    fireEvent.click(lessonTypeSelect)
    expect(screen.getByRole("option", { name: "Unspecified" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
  })

  it("renders all week parity options, submits their exact backend values, and falls back to the Week placeholder", async () => {
    const user = userEvent.setup()
    const i18n = createLazyI18n()
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValue({ data: {} })

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <DialogControls lesson={FIRST_LESSON} />
          <EditLessonDialog {...makeDialogProps()} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    await user.click(screen.getByRole("button", { name: "Open with lesson" }))
    const paritySelect = screen.getByRole("combobox", { name: "Week" })
    expect(paritySelect).toHaveTextContent("Both")

    await user.click(paritySelect)
    expect(screen.getByRole("option", { name: "Both" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("option", { name: "Odd" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "Even" })).toBeInTheDocument()

    await user.click(screen.getByRole("option", { name: "Odd" }))
    expect(paritySelect).toHaveTextContent("Odd")
    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(patchSpy).toHaveBeenCalledTimes(1)
    expect(patchSpy).toHaveBeenLastCalledWith(
      "/schedule/lesson-1",
      expect.objectContaining({ parity: "odd" })
    )

    await user.click(screen.getByRole("button", { name: "Open with lesson" }))
    await user.click(screen.getByRole("combobox", { name: "Week" }))
    await user.click(screen.getByRole("option", { name: "Even" }))
    expect(screen.getByRole("combobox", { name: "Week" })).toHaveTextContent("Even")
    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(patchSpy).toHaveBeenCalledTimes(2)
    expect(patchSpy).toHaveBeenLastCalledWith(
      "/schedule/lesson-1",
      expect.objectContaining({ parity: "even" })
    )

    await user.click(screen.getByRole("button", { name: "Open with lesson" }))
    await user.click(screen.getByRole("combobox", { name: "Week" }))
    await user.click(screen.getByRole("option", { name: "Odd" }))
    await user.click(screen.getByRole("combobox", { name: "Week" }))
    await user.click(screen.getByRole("option", { name: "Both" }))
    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(patchSpy).toHaveBeenCalledTimes(3)
    expect(patchSpy).toHaveBeenLastCalledWith(
      "/schedule/lesson-1",
      expect.objectContaining({ parity: "both" })
    )

    unmount()

    const lessonWithUnknownParity: Lesson = { ...FIRST_LESSON }
    Object.defineProperty(lessonWithUnknownParity, "parity", {
      value: "custom",
      enumerable: true,
      configurable: true,
    })

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenEditOnMount lesson={lessonWithUnknownParity}>
            <EditLessonDialog {...makeDialogProps()} />
          </OpenEditOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("combobox", { name: "Week" })).toHaveTextContent("Week")
  })

  it("does not display the inverted-range alert when either or both time inputs are cleared", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenEditOnMount lesson={FIRST_LESSON}>
            <EditLessonDialog {...makeDialogProps()} />
          </OpenEditOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const startInput = screen.getByLabelText("Start time")
    const endInput = screen.getByLabelText("End time")
    const saveButton = screen.getByRole("button", { name: "Save" })

    fireEvent.change(endInput, { target: { value: "" } })
    expect(saveButton).toBeDisabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    fireEvent.change(startInput, { target: { value: "" } })
    expect(saveButton).toBeDisabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("clears a prior save error on reopen and ignores opening edit without a selected lesson", async () => {
    const user = userEvent.setup()
    const i18n = createLazyI18n()
    vi.spyOn(api, "patch").mockRejectedValueOnce(new Error("save failed"))
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <DialogControls lesson={FIRST_LESSON} />
          <EditLessonDialog {...makeDialogProps()} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    await user.click(screen.getByRole("button", { name: "Open with lesson" }))
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText("Couldn't save changes")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Open without lesson" }))
    expect(screen.getByRole("dialog", { name: "Edit lesson" })).toBeInTheDocument()
    expect(screen.getByLabelText("Subject")).toHaveValue("Linear Algebra")

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: "Open with lesson" }))
    expect(screen.queryByText("Couldn't save changes")).not.toBeInTheDocument()
  })

  it("rolls back the exact edited lesson when it is not first in the schedule", async () => {
    const user = userEvent.setup()
    const i18n = createLazyI18n()
    let schedule: Lesson[] = [FIRST_LESSON, SECOND_LESSON]
    const applyScheduleUpdate = vi.fn((updater: (prev: Lesson[]) => Lesson[]) => {
      schedule = updater(schedule)
      return schedule
    })
    vi.spyOn(api, "patch").mockRejectedValueOnce(new Error("server failure"))
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenEditOnMount lesson={SECOND_LESSON}>
            <EditLessonDialog {...makeDialogProps({ schedule, applyScheduleUpdate })} />
          </OpenEditOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const subjectInput = screen.getByLabelText("Subject")
    await user.clear(subjectInput)
    await user.type(subjectInput, "Statistical Physics")
    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(await screen.findByText("Couldn't save changes")).toBeInTheDocument()
    expect(schedule).toEqual([FIRST_LESSON, SECOND_LESSON])
  })

  it("prevents default submit, clears error on retry, re-enables save after failure, and shows updated snackbar", async () => {
    const user = userEvent.setup()
    const i18n = createLazyI18n()
    let resolveRetry!: () => void
    const patchSpy = vi
      .spyOn(api, "patch")
      .mockRejectedValueOnce(new Error("temporary outage"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = () => resolve({ data: {} })
          })
      )
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
    const refresh = vi.fn()

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenEditOnMount lesson={FIRST_LESSON}>
            <EditLessonDialog {...makeDialogProps({ refresh })} />
            <SnackbarProbe />
          </OpenEditOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const saveButton = screen.getByRole("button", { name: "Save" })
    const form = saveButton.closest("form")!

    await user.click(saveButton)
    expect(await within(form).findByText("Couldn't save changes")).toBeInTheDocument()
    expect(form.querySelectorAll("p")).toHaveLength(1)
    expect(form.querySelector("p")).toHaveTextContent("Couldn't save changes")
    expect(saveButton).not.toHaveAttribute("aria-busy")
    expect(saveButton).not.toHaveAttribute("aria-disabled")
    expect(saveButton).toBeEnabled()

    const submitEvent = createEvent.submit(form)
    fireEvent(form, submitEvent)
    expect(submitEvent.defaultPrevented).toBe(true)

    expect(patchSpy).toHaveBeenCalledTimes(2)
    expect(saveButton).toHaveAttribute("aria-busy", "true")
    expect(form.querySelectorAll("p")).toHaveLength(0)

    await act(async () => {
      resolveRetry()
    })

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Changes saved")
    expect(refresh).toHaveBeenCalledOnce()
  })
})
