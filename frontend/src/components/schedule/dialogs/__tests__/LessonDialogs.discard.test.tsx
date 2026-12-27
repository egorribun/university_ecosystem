type FocusTrapModule = typeof import("focus-trap")
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

const apiMocks = vi.hoisted(() => ({ post: vi.fn(), patch: vi.fn() }))

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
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

vi.mock("@/api/client", () => ({ default: apiMocks }))
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))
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
    <button type="button" onClick={() => onChange("t-1", "")}>
      choose-account
    </button>
  ),
}))

import { AddLessonDialog } from "@/components/schedule/dialogs/AddLessonDialog"
import { EditLessonDialog } from "@/components/schedule/dialogs/EditLessonDialog"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

const LESSON: Lesson = {
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "1970-01-05T09:00:00Z",
  end_time: "1970-01-05T10:30:00Z",
  subject: "Algebra",
  teacher: "Ivanova",
  room: "A-101",
  lesson_type: "lecture",
  group_id: "g1",
}

const TYPES = [
  { value: "lecture", label: "Lecture" },
  { value: "practice", label: "Practice" },
]

function Openers() {
  const { openDialog, closeDialog, setAddDay } = useSchedulePage()
  const addOn = (day: string) => {
    setAddDay(day)
    openDialog("add")
  }
  return (
    <>
      <button type="button" onClick={() => addOn("monday")}>
        add monday
      </button>
      <button type="button" onClick={() => addOn("friday")}>
        add friday
      </button>
      <button type="button" onClick={() => openDialog("edit", LESSON)}>
        edit lesson
      </button>
      <button type="button" onClick={() => openDialog("edit")}>
        edit without lesson
      </button>
      <button type="button" onClick={() => openDialog("edit", { ...LESSON, id: "l2" })}>
        edit another lesson
      </button>
      <button type="button" onClick={closeDialog}>
        close from outside
      </button>
    </>
  )
}

function renderPage() {
  return render(
    <SchedulePageProvider>
      <Openers />
      <AddLessonDialog
        selectedGroupId="g1"
        defaultLessonType="lecture"
        lessonTypeOptions={TYPES}
        lessonTypeConfigs={[]}
        refresh={vi.fn()}
      />
      <EditLessonDialog
        schedule={[LESSON]}
        lessonTypeOptions={TYPES}
        toBackendLessonType={(value) => value ?? "lecture"}
        applyScheduleUpdate={vi.fn()}
        refresh={vi.fn()}
      />
    </SchedulePageProvider>
  )
}

const button = (name: string) => screen.getByRole("button", { name })
const question = () => screen.queryByRole("alertdialog")
const addForm = () => screen.queryByRole("dialog", { name: "schedule:dialog.addTitle" })
const editForm = () => screen.queryByRole("dialog", { name: "schedule:dialog.editTitle" })
const subject = () => screen.getByRole("textbox", { name: "schedule:form.subject" })

beforeEach(() => {
  apiMocks.post.mockReset().mockResolvedValue({ data: {} })
  apiMocks.patch.mockReset().mockResolvedValue({ data: {} })
})

describe.each([
  ["add lesson", "add monday", addForm],
  ["edit lesson", "edit lesson", editForm],
])("closing the %s form", (_name, opener, form) => {
  async function open() {
    const user = userEvent.setup()
    renderPage()
    await user.click(button(opener))
    return user
  }

  it.each(["Escape", "Cancel"])("closes an untouched form at once on %s", async (way) => {
    const user = await open()

    if (way === "Escape") await user.keyboard("{Escape}")
    else await user.click(button("common:buttons.cancel"))

    expect(form()).not.toBeInTheDocument()
    expect(question()).not.toBeInTheDocument()
  })

  it.each(["Escape", "Cancel"])("asks on %s once something was typed", async (way) => {
    const user = await open()
    await user.type(subject(), " notes")

    if (way === "Escape") await user.keyboard("{Escape}")
    else await user.click(button("common:buttons.cancel"))

    expect(question()).toBeInTheDocument()
    expect(form()).toBeInTheDocument()
  })

  it.each(["Escape", "Keep editing"])(
    "keeps the text and the focus trap when the question is answered with %s",
    async (answer) => {
      const user = await open()
      await user.type(subject(), " notes")

      await user.keyboard("{Escape}")
      await waitFor(() => expect(button("common:buttons.keepEditing")).toHaveFocus())
      if (answer === "Escape") await user.keyboard("{Escape}")
      else await user.click(button("common:buttons.keepEditing"))

      expect(question()).not.toBeInTheDocument()
      expect((subject() as HTMLInputElement).value).toMatch(/ notes$/)
      await waitFor(() => expect(subject()).toHaveFocus())
      await user.tab({ shift: true })
      expect(document.activeElement).not.toBe(subject())
      expect(form()?.contains(document.activeElement)).toBe(true)
      // The form still answers Escape itself: its trap was never released.
      await user.keyboard("{Escape}")
      expect(question()).toBeInTheDocument()
    }
  )

  it("closes and starts afresh once the changes are discarded", async () => {
    const user = await open()
    const before = (subject() as HTMLInputElement).value
    await user.type(subject(), " notes")

    await user.keyboard("{Escape}")
    await user.click(button("common:buttons.discardChanges"))

    expect(form()).not.toBeInTheDocument()
    await user.click(button(opener))
    expect(subject()).toHaveValue(before)
    await user.keyboard("{Escape}")
    expect(form()).not.toBeInTheDocument()
  })

  it("gives the focus back to the button that opened the form once discarded", async () => {
    const user = await open()
    await user.type(subject(), " notes")
    await user.keyboard("{Escape}")

    await user.click(button("common:buttons.discardChanges"))

    expect(form()).not.toBeInTheDocument()
    await waitFor(() => expect(button(opener)).toHaveFocus())
  })

  it("closes only an open list on Escape, whether or not something was typed", async () => {
    const user = await open()
    const week = () => screen.getByRole("combobox", { name: "schedule:form.week" })

    await user.click(week())
    expect(screen.getByRole("listbox")).toBeInTheDocument()
    await user.keyboard("{Escape}")

    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(form()).toBeInTheDocument()
    expect(question()).not.toBeInTheDocument()

    await user.type(subject(), " notes")
    await user.click(week())
    await user.keyboard("{Escape}")
    expect(question()).not.toBeInTheDocument()

    // With the list closed, Escape is the form's again.
    await user.keyboard("{Escape}")
    expect(question()).toBeInTheDocument()
  })

  it("asks nothing when the typed text is erased again", async () => {
    const user = await open()
    await user.type(subject(), "x{Backspace}")

    await user.keyboard("{Escape}")

    expect(form()).not.toBeInTheDocument()
    expect(question()).not.toBeInTheDocument()
  })
})

describe("closing a lesson form, particular cases", () => {
  it("counts a chosen teacher account as a change of the new lesson", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(button("add monday"))
    await user.click(button("choose-account"))

    await user.keyboard("{Escape}")

    expect(question()).toBeInTheDocument()
  })

  it("keeps the opening snapshot across edits when checking for changes", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(button("add monday"))
    await user.click(button("choose-account"))
    await user.type(subject(), "x{Backspace}")

    await user.keyboard("{Escape}")

    expect(question()).toBeInTheDocument()
  })

  it("forgets the edits of one day when the form moves to another", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(button("add monday"))
    await user.type(subject(), "Draft")
    await user.click(button("close from outside"))
    await user.click(button("add friday"))

    expect(subject()).toHaveValue("")
    await user.keyboard("{Escape}")

    expect(addForm()).not.toBeInTheDocument()
    expect(question()).not.toBeInTheDocument()
  })

  it("asks nothing about the fields a successful add left filled in", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(button("add monday"))
    await user.type(subject(), "Physics")
    await user.type(screen.getByLabelText("schedule:form.startTime"), "09:00")
    await user.type(screen.getByLabelText("schedule:form.endTime"), "10:00")
    await user.click(button("schedule:buttons.add"))
    await waitFor(() => expect(addForm()).not.toBeInTheDocument())

    await user.click(button("add monday"))
    expect(screen.getByLabelText("schedule:form.startTime")).toHaveValue("09:00")
    expect(screen.getByLabelText("schedule:form.endTime")).toHaveValue("10:00")
    await user.keyboard("{Escape}")

    expect(addForm()).not.toBeInTheDocument()
    expect(question()).not.toBeInTheDocument()
  })

  it.each(["Escape", "Cancel"])(
    "closes the edit form opened without a lesson at once on %s",
    async (way) => {
      const user = userEvent.setup()
      renderPage()
      await user.click(button("edit without lesson"))

      if (way === "Escape") await user.keyboard("{Escape}")
      else await user.click(button("common:buttons.cancel"))

      expect(editForm()).not.toBeInTheDocument()
      expect(question()).not.toBeInTheDocument()
    }
  )

  describe.each([
    ["add monday", addForm, "schedule:buttons.add"],
    ["edit lesson", editForm, "common:buttons.save"],
  ])("leaving while the save runs (%s)", (opener, form, submit) => {
    async function save() {
      let finish!: () => void
      let fail!: () => void
      const pending = new Promise((resolve, reject) => {
        finish = () => resolve({ data: {} })
        fail = () => reject(new Error("no answer"))
      })
      apiMocks.post.mockReturnValue(pending)
      apiMocks.patch.mockReturnValue(pending)
      const user = userEvent.setup()
      renderPage()
      await user.click(button(opener))
      await user.clear(subject())
      await user.type(subject(), "Physics")
      if (opener === "add monday") {
        await user.type(screen.getByLabelText("schedule:form.startTime"), "09:00")
        await user.type(screen.getByLabelText("schedule:form.endTime"), "10:00")
      }
      await user.click(button(submit))
      return { user, pending, finish, fail }
    }

    const calls = () => apiMocks.post.mock.calls.length + apiMocks.patch.mock.calls.length

    it.each(["Escape", "Cancel"])(
      "asks nothing on %s, says it is saving, and closes once saved",
      async (way) => {
        const { user, pending, finish } = await save()

        if (way === "Escape") await user.keyboard("{Escape}")
        else await user.click(button("common:buttons.cancel"))

        expect(question()).not.toBeInTheDocument()
        expect(form()).toBeInTheDocument()
        expect(button("common:buttons.cancel")).toBeDisabled()
        expect(screen.getByRole("status")).toHaveTextContent("common:statuses.saving")

        await act(async () => {
          finish()
          await pending
        })
        expect(form()).not.toBeInTheDocument()
        expect(calls()).toBe(1)
      }
    )

    it("takes no more typing while the save runs", async () => {
      const { pending, fail } = await save()

      const fields = () => form()!.querySelectorAll("input, textarea, [role=combobox]")
      expect(fields().length).toBeGreaterThan(5)
      for (const element of fields()) expect(element).toBeDisabled()

      await act(async () => {
        fail()
        await pending.catch(() => undefined)
      })
      for (const element of fields()) expect(element).toBeEnabled()
    })

    it("stays busy when the save of an earlier, closed form settles", async () => {
      const first = await save()
      await first.user.click(button("close from outside"))
      apiMocks.post.mockReturnValue(new Promise(() => undefined))
      apiMocks.patch.mockReturnValue(new Promise(() => undefined))
      // One lesson cannot be saved twice at a time, so the edit form takes another one.
      await first.user.click(button(opener === "edit lesson" ? "edit another lesson" : opener))
      await first.user.type(subject(), " again")
      await first.user.click(button(submit))
      expect(calls()).toBe(2)

      await act(async () => {
        first.finish()
        await first.pending
      })

      expect(form()).toBeInTheDocument()
      expect(button("common:buttons.cancel")).toBeDisabled()
      expect(screen.getByRole("status")).toHaveTextContent("common:statuses.saving")
    })

    it("keeps the form and the typed text when the save then fails", async () => {
      const { user, pending, fail } = await save()
      await user.keyboard("{Escape}")

      await act(async () => {
        fail()
        await pending.catch(() => undefined)
      })

      expect(form()).toBeInTheDocument()
      expect(subject()).toHaveValue("Physics")
      expect(screen.queryByText("common:statuses.saving")).not.toBeInTheDocument()
      expect(button("common:buttons.cancel")).toBeEnabled()

      await user.keyboard("{Escape}")
      expect(question()).toBeInTheDocument()
    })

    it("gives the focus back to the opener when the save lands", async () => {
      const { pending, finish } = await save()

      await act(async () => {
        finish()
        await pending
      })

      expect(form()).not.toBeInTheDocument()
      await waitFor(() => expect(button(opener)).toHaveFocus())
    })
  })

  it("asks about text typed into a lesson whose earlier save still runs", async () => {
    apiMocks.patch.mockReturnValue(new Promise(() => undefined))
    const user = userEvent.setup()
    renderPage()
    await user.click(button("edit lesson"))
    await user.type(subject(), " one")
    await user.click(button("common:buttons.save"))
    await user.click(button("close from outside"))

    await user.click(button("edit lesson"))
    await user.type(subject(), " two")
    await user.keyboard("{Escape}")

    expect(question()).toBeInTheDocument()
  })

  it("closes only the open lesson type list on Escape before asking to discard", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(button("add monday"))
    await user.type(subject(), "Physics")

    const lessonType = screen.getByRole("combobox", { name: "schedule:form.lessonType" })
    await user.click(lessonType)
    expect(screen.getByRole("listbox")).toBeInTheDocument()

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(addForm()).toBeInTheDocument()
    expect(question()).not.toBeInTheDocument()
    expect(subject()).toHaveValue("Physics")

    await user.keyboard("{Escape}")
    expect(question()).toBeInTheDocument()
  })
})
