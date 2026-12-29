import { AxiosError, AxiosHeaders } from "axios"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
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
    <>
      <button type="button" onClick={() => onChange("t-1", "")}>
        choose-account
      </button>
      <button type="button" onClick={() => onChange(null)}>
        remove-account
      </button>
    </>
  ),
}))

import api from "@/api/client"
import * as logger from "@/app/logger"
import { AddLessonDialog } from "@/components/schedule/dialogs/AddLessonDialog"
import type { LessonTypeConfig } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

const LESSON_TYPE_OPTIONS = [
  { value: "lecture", label: "Lecture" },
  { value: "practice", label: "Practice" },
]

const LESSON_TYPE_CONFIGS: LessonTypeConfig[] = [
  { id: "lecture", backend: ["LECTURE"], label: "Lecture", color: "#111" },
  { id: "practice", backend: ["PRACTICE"], label: "Practice", color: "#222" },
]

function Controls() {
  const { openDialog, setAddDay } = useSchedulePage()
  return (
    <button
      type="button"
      onClick={() => {
        setAddDay("monday")
        openDialog("add")
      }}
    >
      add monday
    </button>
  )
}

function SnackbarProbe() {
  const { snackbarMessage, snackbarSeverity } = useSchedulePage()
  return snackbarMessage ? (
    <div role={snackbarSeverity === "error" ? "alert" : "status"}>{snackbarMessage}</div>
  ) : null
}

function renderAddDialog(overrides: Partial<Parameters<typeof AddLessonDialog>[0]> = {}) {
  const props: Parameters<typeof AddLessonDialog>[0] = {
    selectedGroupId: "g1",
    defaultLessonType: "lecture",
    lessonTypeOptions: LESSON_TYPE_OPTIONS,
    lessonTypeConfigs: LESSON_TYPE_CONFIGS,
    refresh: vi.fn(),
    ...overrides,
  }
  render(
    <SchedulePageProvider>
      <Controls />
      <SnackbarProbe />
      <AddLessonDialog {...props} />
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

async function fillRequiredFields(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("schedule:form.subject"), "Algorithms")
  fireEvent.change(screen.getByLabelText("schedule:form.startTime"), {
    target: { value: "09:00" },
  })
  fireEvent.change(screen.getByLabelText("schedule:form.endTime"), {
    target: { value: "10:00" },
  })
}

describe("AddLessonDialog contracts", () => {
  beforeEach(() => {
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("treats choosing then removing an unnamed teacher account as clean", async () => {
    const user = userEvent.setup()
    renderAddDialog()

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await user.click(screen.getByRole("button", { name: "choose-account" }))
    await user.click(screen.getByRole("button", { name: "remove-account" }))
    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
    ).not.toBeInTheDocument()
  })

  it("clears the edit snapshot on discard after a prior submit", async () => {
    const user = userEvent.setup()
    vi.spyOn(api, "post").mockResolvedValueOnce({ data: {} })
    renderAddDialog()

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await fillRequiredFields(user)
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
      ).not.toBeInTheDocument()
    )

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await user.type(screen.getByLabelText("schedule:form.subject"), "Draft")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.discardChanges" }))
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
      ).not.toBeInTheDocument()
    )

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
    ).not.toBeInTheDocument()
  })

  it("calls refresh when a succeeded add receipt is current", async () => {
    const user = userEvent.setup()
    const invalidate = vi.fn().mockResolvedValue(undefined)
    const refresh = vi.fn()
    vi.spyOn(api, "post").mockResolvedValueOnce({ data: {} })

    renderAddDialog({
      refresh,
      captureScheduleReceipt: () => ({ isCurrent: () => true, invalidate }),
    })

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await fillRequiredFields(user)
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))

    await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    expect(invalidate).not.toHaveBeenCalled()
  })

  it("shows the generic add error for a non-409 HTTP error response", async () => {
    const user = userEvent.setup()
    vi.spyOn(api, "post").mockRejectedValueOnce(httpError(500, "Internal Server Error"))

    renderAddDialog()

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await fillRequiredFields(user)
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await act(async () => {})

    expect(screen.getByRole("alert")).toHaveTextContent("schedule:snackbar.addError")
  })

  it.each([
    [
      "teacher",
      async () => {
        fireEvent.change(screen.getByLabelText("schedule:form.teacher"), {
          target: { value: "Ada" },
        })
      },
    ],
    [
      "room",
      async () => {
        fireEvent.change(screen.getByLabelText("schedule:form.room"), {
          target: { value: "B-202" },
        })
      },
    ],
    [
      "startTime",
      async () => {
        fireEvent.change(screen.getByLabelText("schedule:form.startTime"), {
          target: { value: "08:00" },
        })
      },
    ],
    [
      "endTime",
      async () => {
        fireEvent.change(screen.getByLabelText("schedule:form.endTime"), {
          target: { value: "09:30" },
        })
      },
    ],
    [
      "lessonType",
      async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(screen.getByRole("combobox", { name: "schedule:form.lessonType" }))
        await user.click(await screen.findByRole("option", { name: "Practice" }))
      },
    ],
    [
      "parity",
      async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(screen.getByRole("combobox", { name: "schedule:form.week" }))
        await user.click(await screen.findByRole("option", { name: "schedule:week.odd" }))
      },
    ],
  ])("asks to discard when only %s was edited", async (_field, applyEdit) => {
    const user = userEvent.setup()
    renderAddDialog()

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await applyEdit(user)
    await user.keyboard("{Escape}")

    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "schedule:dialog.addTitle" })).toBeInTheDocument()
  })
})
