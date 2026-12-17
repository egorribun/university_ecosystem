import { useEffect, type ReactNode } from "react"
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import i18next, { type BackendModule, type i18n as I18nInstance } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"
import commonEn from "@/i18n/locales/en/common.json"
import scheduleEn from "@/i18n/locales/en/schedule.json"

const apiMocks = vi.hoisted(() => ({
  post: vi.fn(() => Promise.resolve({ data: {} })),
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

import {
  AddLessonDialog,
  isAddLessonFormValid,
  recurringLessonDateTime,
} from "@/components/schedule/dialogs/AddLessonDialog"
import type { LessonTypeConfig } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

type LocaleResources = Record<string, Record<string, Record<string, unknown>>>

function createLazyI18n(resources: LocaleResources): I18nInstance {
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      const bundle = resources[language]?.[namespace]
      if (bundle) {
        callback(null, bundle)
      } else {
        callback(new Error(`Namespace ${language}/${namespace} not found`), null)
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
      initAsync: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })
  return instance
}

const LESSON_TYPE_OPTIONS = [
  { value: "lecture", label: "Lecture" },
  { value: "practice", label: "Practice" },
]

const LESSON_TYPE_CONFIGS: LessonTypeConfig[] = [
  { id: "lecture", backend: ["LECTURE"], label: "Lecture", color: "#111" },
  { id: "practice", backend: ["PRACTICE"], label: "Practice", color: "#222" },
]

function makeBaseProps(overrides: Partial<Parameters<typeof AddLessonDialog>[0]> = {}) {
  return {
    selectedGroupId: "group-1" as string | null,
    defaultLessonType: "lecture",
    lessonTypeOptions: LESSON_TYPE_OPTIONS,
    lessonTypeConfigs: LESSON_TYPE_CONFIGS,
    refresh: vi.fn(),
    ...overrides,
  }
}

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

function SessionControls() {
  const { closeDialog, openDialog, setAddDay, snackbarMessage, snackbarSeverity } =
    useSchedulePage()
  return (
    <>
      <button type="button" onClick={closeDialog}>
        Close session
      </button>
      <button
        type="button"
        onClick={() => {
          setAddDay("monday")
          openDialog("add")
        }}
      >
        Open new session
      </button>
      <output aria-label="Schedule feedback">
        {snackbarMessage ? `${snackbarMessage}|${snackbarSeverity}` : ""}
      </output>
    </>
  )
}

function renderWithProvider(
  props: ReturnType<typeof makeBaseProps> = makeBaseProps(),
  addDay: string | null = "monday"
) {
  const i18n = createLazyI18n({
    en: {
      schedule: scheduleEn,
      common: commonEn,
    },
  })

  const view = render(
    <I18nextProvider i18n={i18n}>
      <SchedulePageProvider>
        <OpenAddHarness addDay={addDay}>
          <SessionControls />
          <AddLessonDialog {...props} />
        </OpenAddHarness>
      </SchedulePageProvider>
    </I18nextProvider>
  )

  return {
    ...view,
    rerenderDialog: (nextProps: ReturnType<typeof makeBaseProps>, nextAddDay = addDay) =>
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <SchedulePageProvider>
            <OpenAddHarness addDay={nextAddDay}>
              <SessionControls />
              <AddLessonDialog {...nextProps} />
            </OpenAddHarness>
          </SchedulePageProvider>
        </I18nextProvider>
      ),
  }
}

function fillValidLesson(subject = "Linear Algebra", startTime = "09:00", endTime = "10:30") {
  fireEvent.change(screen.getByLabelText("Subject"), { target: { value: subject } })
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: startTime } })
  fireEvent.change(screen.getByLabelText("End time"), { target: { value: endTime } })
}

describe("AddLessonDialog time validation helpers", () => {
  it("enforces start and end anchors in recurringLessonDateTime", () => {
    expect(recurringLessonDateTime("monday", "00:00")).toBe("1970-01-05T00:00:00")
    expect(recurringLessonDateTime("monday", "20:00")).toBe("1970-01-05T20:00:00")
    expect(recurringLessonDateTime("sunday", "23:59")).toBe("1970-01-11T23:59:00")

    expect(() => recurringLessonDateTime("monday", "x09:00")).toThrow(
      "Invalid recurring lesson time"
    )
    expect(() => recurringLessonDateTime("monday", "009:00")).toThrow(
      "Invalid recurring lesson time"
    )
    expect(() => recurringLessonDateTime("monday", "09:00x")).toThrow(
      "Invalid recurring lesson time"
    )
    expect(() => recurringLessonDateTime("monday", "09:00:00")).toThrow(
      "Invalid recurring lesson time"
    )
  })

  it("enforces anchors and 20:00-23:59 hour bounds in isAddLessonFormValid", () => {
    expect(isAddLessonFormValid({ subject: "Math", startTime: "20:00", endTime: "23:59" })).toBe(
      true
    )
    expect(isAddLessonFormValid({ subject: "Math", startTime: "24:00", endTime: "29:00" })).toBe(
      false
    )
    expect(isAddLessonFormValid({ subject: "Math", startTime: "009:00", endTime: "10:30" })).toBe(
      false
    )
    expect(isAddLessonFormValid({ subject: "Math", startTime: "09:00", endTime: "x10:30" })).toBe(
      false
    )
    expect(isAddLessonFormValid({ subject: "Math", startTime: "09:00x", endTime: "10:30" })).toBe(
      false
    )
    expect(isAddLessonFormValid({ subject: "Math", startTime: "09:00", endTime: "10:30x" })).toBe(
      false
    )
  })
})

describe("AddLessonDialog edge behavior", () => {
  beforeEach(() => {
    apiMocks.post.mockClear()
    apiMocks.post.mockResolvedValue({ data: {} })
  })

  it("renders accessible description, empty initial time attributes, lesson type placeholder, and default Both week option", () => {
    renderWithProvider(makeBaseProps({ defaultLessonType: "" }))

    const dialog = screen.getByRole("dialog", { name: "Add lesson" })
    expect(dialog).toHaveAccessibleDescription(
      "Fill in the details to add a new lesson to the schedule."
    )

    const startInput = screen.getByLabelText<HTMLInputElement>("Start time")
    const endInput = screen.getByLabelText<HTMLInputElement>("End time")
    expect(startInput.value).toBe("")
    expect(startInput.defaultValue).toBe("")
    expect(endInput.value).toBe("")
    expect(endInput.defaultValue).toBe("")

    expect(screen.getByRole("combobox", { name: "Lesson type" })).toHaveTextContent("Lesson type")
    expect(screen.getByRole("combobox", { name: "Week" })).toHaveTextContent("Both")
  })

  it("allows selecting Even and switching back to Both parity before submitting", async () => {
    const user = userEvent.setup()
    renderWithProvider()

    fillValidLesson()
    const paritySelect = screen.getByRole("combobox", { name: "Week" })
    await user.click(paritySelect)
    await user.click(screen.getByRole("option", { name: "Even" }))
    expect(paritySelect).toHaveTextContent("Even")

    await user.click(screen.getByRole("button", { name: "Add lesson" }))
    expect(apiMocks.post).toHaveBeenCalledTimes(1)
    expect(apiMocks.post).toHaveBeenNthCalledWith(
      1,
      "/schedule",
      expect.objectContaining({ parity: "even" })
    )

    await user.click(screen.getByRole("button", { name: "Open new session" }))
    fillValidLesson("Discrete Math")
    const reopenedParity = screen.getByRole("combobox", { name: "Week" })
    await user.click(reopenedParity)
    await user.click(screen.getByRole("option", { name: "Both" }))
    expect(reopenedParity).toHaveTextContent("Both")

    await user.click(screen.getByRole("button", { name: "Add lesson" }))
    expect(apiMocks.post).toHaveBeenCalledTimes(2)
    expect(apiMocks.post).toHaveBeenNthCalledWith(
      2,
      "/schedule",
      expect.objectContaining({ parity: "both" })
    )
  })

  it("shows the invalid time range alert only when both times are valid and start is at or after end", () => {
    renderWithProvider()

    const startInput = screen.getByLabelText("Start time")
    const endInput = screen.getByLabelText("End time")

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    fireEvent.change(startInput, { target: { value: "09:00" } })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    fireEvent.change(endInput, { target: { value: "10:30" } })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    fireEvent.change(endInput, { target: { value: "09:00" } })
    expect(screen.getByRole("alert")).toHaveTextContent("End time must be after start time")

    fireEvent.change(startInput, { target: { value: "11:00" } })
    expect(screen.getByRole("alert")).toHaveTextContent("End time must be after start time")
  })

  it("preserves the existing lessonType when defaultLessonType becomes empty on rerender", async () => {
    const user = userEvent.setup()
    const props = makeBaseProps({
      defaultLessonType: "lecture",
      lessonTypeOptions: [{ value: "lecture", label: "Lecture" }],
    })
    const { rerenderDialog } = renderWithProvider(props)

    rerenderDialog(
      makeBaseProps({
        defaultLessonType: "",
        lessonTypeOptions: [{ value: "practice", label: "Practice" }],
        refresh: props.refresh,
      })
    )

    fillValidLesson()
    await user.click(screen.getByRole("button", { name: "Add lesson" }))

    expect(apiMocks.post).toHaveBeenCalledTimes(1)
    expect(apiMocks.post).toHaveBeenCalledWith(
      "/schedule",
      expect.objectContaining({ lesson_type: "LECTURE" })
    )
  })

  it("prevents default browser submission on form submit", () => {
    renderWithProvider()

    const form = screen.getByRole("button", { name: "Add lesson" }).closest("form")
    expect(form).not.toBeNull()

    const submitEvent = createEvent.submit(form!)
    fireEvent(form!, submitEvent)
    expect(submitEvent.defaultPrevented).toBe(true)
    expect(apiMocks.post).not.toHaveBeenCalled()
  })

  it("surfaces the error snackbar on POST failure and clears loading so the user can retry", async () => {
    const user = userEvent.setup()
    let rejectFirst!: (reason: Error) => void
    apiMocks.post
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject
          })
      )
      .mockResolvedValueOnce({ data: {} })

    const props = makeBaseProps()
    renderWithProvider(props)

    fillValidLesson()
    const submitButton = screen.getByRole("button", { name: "Add lesson" })
    await user.click(submitButton)

    expect(apiMocks.post).toHaveBeenCalledTimes(1)
    expect(submitButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      rejectFirst(new Error("network failure"))
    })

    expect(screen.getByRole("status", { name: "Schedule feedback" })).toHaveTextContent(
      "Couldn't add the lesson|error"
    )
    expect(submitButton).not.toHaveAttribute("aria-busy")

    await user.click(submitButton)
    expect(apiMocks.post).toHaveBeenCalledTimes(2)
    expect(props.refresh).toHaveBeenCalledTimes(1)
  })

  it("keeps the active session loading when an earlier cancelled request settles first", async () => {
    const user = userEvent.setup()
    let resolveFirst!: (value: { data: Record<string, never> }) => void
    let resolveSecond!: (value: { data: Record<string, never> }) => void
    apiMocks.post
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          })
      )

    const props = makeBaseProps()
    renderWithProvider(props)

    fillValidLesson("First session")
    await user.click(screen.getByRole("button", { name: "Add lesson" }))
    expect(apiMocks.post).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: "Open new session" }))
    fillValidLesson("Second session")

    const secondSubmit = screen.getByRole("button", { name: "Add lesson" })
    await user.click(secondSubmit)
    expect(apiMocks.post).toHaveBeenCalledTimes(2)
    expect(secondSubmit).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      resolveFirst({ data: {} })
    })

    expect(props.refresh).toHaveBeenCalledTimes(1)
    expect(secondSubmit).toHaveAttribute("aria-busy", "true")

    const form = secondSubmit.closest("form")
    fireEvent.submit(form!)
    expect(apiMocks.post).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveSecond({ data: {} })
    })

    expect(props.refresh).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole("dialog", { name: "Add lesson" })).not.toBeInTheDocument()
  })

  it("does not display an error snackbar in a reopened session when a cancelled request rejects", async () => {
    const user = userEvent.setup()
    let rejectCancelled!: (reason: Error) => void
    apiMocks.post.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectCancelled = reject
        })
    )

    const props = makeBaseProps()
    renderWithProvider(props)

    fillValidLesson("Cancelled session")
    await user.click(screen.getByRole("button", { name: "Add lesson" }))
    expect(apiMocks.post).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: "Open new session" }))
    expect(screen.getByRole("dialog", { name: "Add lesson" })).toBeInTheDocument()

    await act(async () => {
      rejectCancelled(new Error("stale failure"))
    })

    expect(screen.getByRole("status", { name: "Schedule feedback" })).toBeEmptyDOMElement()
    expect(screen.getByRole("dialog", { name: "Add lesson" })).toBeInTheDocument()
    expect(props.refresh).not.toHaveBeenCalled()
  })
})
