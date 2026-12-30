import { useEffect } from "react"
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
  TeacherAccountField: () => null,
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

function Controls({ onCloseReady }: { onCloseReady: (close: () => void) => void }) {
  const { openDialog, closeDialog, setAddDay } = useSchedulePage()
  useEffect(() => {
    onCloseReady(closeDialog)
  }, [closeDialog, onCloseReady])
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setAddDay("monday")
          openDialog("add")
        }}
      >
        add monday
      </button>
      <button
        type="button"
        onClick={() => {
          setAddDay("tuesday")
          openDialog("add")
        }}
      >
        add tuesday
      </button>
      <button type="button" onClick={closeDialog}>
        close from outside
      </button>
    </>
  )
}

function renderAddDialog(overrides: Partial<Parameters<typeof AddLessonDialog>[0]> = {}) {
  let closeDialogFromOutside = () => {}
  const bindClose = (close: () => void) => {
    closeDialogFromOutside = close
  }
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
      <Controls onCloseReady={bindClose} />
      <AddLessonDialog {...props} />
    </SchedulePageProvider>
  )
  return { ...props, closeFromOutside: () => closeDialogFromOutside() }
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

describe("AddLessonDialog edges", () => {
  beforeEach(() => {
    vi.spyOn(logger, "logError").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("clears the edit snapshot when switching to another day after a prior submit", async () => {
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
    fireEvent.click(screen.getByRole("button", { name: "close from outside" }))
    await user.click(screen.getByRole("button", { name: "add tuesday" }))
    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
    ).not.toBeInTheDocument()
  })

  it("dismisses the discard question and returns focus to the opener when closed from outside", async () => {
    const user = userEvent.setup()
    const { closeFromOutside } = renderAddDialog()

    const opener = screen.getByRole("button", { name: "add monday" })
    await user.click(opener)
    await user.type(screen.getByLabelText("schedule:form.subject"), "Draft")
    await user.keyboard("{Escape}")
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    act(() => {
      closeFromOutside()
    })

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
    ).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("invalidates the receipt instead of calling refresh when a succeeded add receipt is stale", async () => {
    const user = userEvent.setup()
    const invalidate = vi.fn().mockResolvedValue(undefined)
    const refresh = vi.fn()
    let current = true
    let resolvePost!: () => void
    vi.spyOn(api, "post").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePost = () => resolve({ data: {} })
        })
    )

    renderAddDialog({
      refresh,
      captureScheduleReceipt: () => ({ isCurrent: () => current, invalidate }),
    })

    await user.click(screen.getByRole("button", { name: "add monday" }))
    await fillRequiredFields(user)
    await user.click(screen.getByRole("button", { name: "schedule:buttons.add" }))
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce())

    current = false
    await act(async () => {
      resolvePost()
    })

    await waitFor(() => expect(invalidate).toHaveBeenCalledOnce())
    expect(refresh).not.toHaveBeenCalled()
  })
})
