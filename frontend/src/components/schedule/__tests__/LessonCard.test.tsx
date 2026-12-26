import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { checkA11y } from "@/tests/axeTest"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { LessonCard } from "@/components/schedule/LessonCard"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import enSchedule from "@/i18n/locales/en/schedule.json"

function makeLesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: "lesson-1",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Dr. Ivanova",
    room: "101",
    lesson_type: "lecture",
    ...overrides,
  }
}

describe("LessonCard", () => {
  it("omits the note indicator by default on a full card", () => {
    render(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        onDelete={vi.fn()}
        getLessonTypeColor={() => "#6366f1"}
        getLessonTypeLabel={(value) => value ?? "Lesson"}
      />
    )

    expect(screen.queryByTitle("Has a note")).not.toBeInTheDocument()
  })

  it("gives the open button no tooltip when the card has nothing to put into it", () => {
    render(
      <LessonCard
        lesson={makeLesson({ subject: "" })}
        isConflict={false}
        onDelete={vi.fn()}
        onOpen={vi.fn()}
        getLessonTypeColor={() => "#6366f1"}
        getLessonTypeLabel={(value) => value ?? "Lesson"}
      />
    )

    expect(screen.getByRole("button")).not.toHaveAttribute("title")
  })

  it("loads the schedule translation namespace on demand when rendering localized labels", () => {
    const instance = createLazyI18n({ schedule: enSchedule }, { defaultNS: "common" })
    render(
      <I18nextProvider i18n={instance}>
        <LessonCard
          lesson={makeLesson()}
          isConflict
          canEdit
          onDelete={vi.fn()}
          getLessonTypeColor={() => "#6366f1"}
          getLessonTypeLabel={(value) => value ?? "Lesson"}
        />
      </I18nextProvider>
    )

    expect(screen.getByText("Schedule conflict")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Delete lesson" })).toBeInTheDocument()
  })

  it("prevents default browser behavior on Enter and Space when opening a card", async () => {
    const user = userEvent.setup()
    const onOpen = vi.fn()
    render(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        onDelete={vi.fn()}
        onOpen={onOpen}
        getLessonTypeColor={() => "#6366f1"}
        getLessonTypeLabel={(value) => value ?? "Lesson"}
      />
    )

    const openButton = screen.getByRole("button", { name: /Linear Algebra/ })
    expect(openButton.tagName).toBe("BUTTON")
    expect(openButton).toHaveAttribute("type", "button")
    openButton.focus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    await user.keyboard("{Escape}")
    expect(onOpen).toHaveBeenCalledTimes(2)
  })

  it("has no nested-interactive axe violations on an editable card with onOpen", async () => {
    const onOpen = vi.fn()
    const onDelete = vi.fn()
    const instance = createLazyI18n({ schedule: enSchedule }, { defaultNS: "common" })
    const { container, rerender } = render(
      <I18nextProvider i18n={instance}>
        <LessonCard
          lesson={makeLesson()}
          isConflict={false}
          canEdit
          onOpen={onOpen}
          onDelete={onDelete}
          getLessonTypeColor={() => "#6366f1"}
          getLessonTypeLabel={(value) => value ?? "Lesson"}
        />
      </I18nextProvider>
    )

    await checkA11y(container)

    const openButton = screen.getByRole("button", { name: /Linear Algebra/ })
    const deleteButton = screen.getByRole("button", { name: "Delete lesson" })

    expect(openButton.tagName).toBe("BUTTON")
    expect(deleteButton.tagName).toBe("BUTTON")
    expect(openButton.contains(deleteButton)).toBe(false)
    expect(deleteButton.contains(openButton)).toBe(false)
    expect(
      Boolean(openButton.compareDocumentPosition(deleteButton) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true)

    const expectedName = "lecture09:00–10:30 Linear Algebra Dr. Ivanova101"
    expect(openButton).toHaveAccessibleName(expectedName)
    expect(openButton).not.toHaveAccessibleName(/Delete lesson/)

    fireEvent.click(openButton)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()

    fireEvent.click(deleteButton)
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledTimes(1)

    rerender(
      <I18nextProvider i18n={instance}>
        <LessonCard
          lesson={makeLesson()}
          isConflict={false}
          canEdit={false}
          onOpen={onOpen}
          onDelete={onDelete}
          getLessonTypeColor={() => "#6366f1"}
          getLessonTypeLabel={(value) => value ?? "Lesson"}
        />
      </I18nextProvider>
    )

    const readOnlyOpenButton = screen.getByRole("button", { name: /Linear Algebra/ })
    expect(readOnlyOpenButton).toHaveAccessibleName(expectedName)
  })

  it("layers the delete button above the stretched open button", () => {
    render(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        canEdit
        onOpen={vi.fn()}
        onDelete={vi.fn()}
        getLessonTypeColor={() => "#6366f1"}
        getLessonTypeLabel={(value) => value ?? "Lesson"}
      />
    )

    const openButton = screen.getByRole("button", { name: /Linear Algebra/ })
    const deleteButton = screen.getByRole("button", { name: "Delete lesson" })
    // Above every stacking context of the content (icons with opacity, the
    // animating badge), and below the delete button. -inset-px covers the border.
    expect(openButton).toHaveClass("absolute", "-inset-px", "z-1")
    expect(deleteButton).toHaveClass("z-2")
  })

  it.each([
    [false, false, "Linear Algebra"],
    [true, false, "Linear Algebra · Schedule conflict"],
    [false, true, "Linear Algebra · Has a note"],
  ])(
    "keeps the hidden texts in the tooltip of the open button (conflict %s, note %s)",
    (isConflict, hasNote, tooltip) => {
      // The button covers the card, so only its own tooltip can appear.
      render(
        <LessonCard
          lesson={makeLesson()}
          isConflict={isConflict}
          hasNote={hasNote}
          onOpen={vi.fn()}
          onDelete={vi.fn()}
          getLessonTypeColor={() => "#6366f1"}
          getLessonTypeLabel={(value) => value ?? "Lesson"}
        />
      )

      expect(screen.getByRole("button", { name: /Linear Algebra/ })).toHaveAttribute(
        "title",
        tooltip
      )
    }
  )

  it("labels a compact open button from type and subject only and marks a static current card", async () => {
    const instance = createLazyI18n({ schedule: enSchedule }, { defaultNS: "common" })
    const { container, rerender } = render(
      <I18nextProvider i18n={instance}>
        <LessonCard
          lesson={makeLesson()}
          isConflict={false}
          compact
          onOpen={vi.fn()}
          onDelete={vi.fn()}
          getLessonTypeColor={() => "#6366f1"}
          getLessonTypeLabel={(value) => value ?? "Lesson"}
        />
      </I18nextProvider>
    )

    await checkA11y(container)

    const openButton = screen.getByRole("button", { name: /Linear Algebra/ })
    const labelIds = (openButton.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)
    expect(labelIds).toHaveLength(2)
    expect(document.getElementById(labelIds[0] ?? "")).toHaveTextContent("lecture")
    expect(document.getElementById(labelIds[0] ?? "")).toHaveTextContent("09:00–10:30")
    expect(document.getElementById(labelIds[1] ?? "")?.tagName).toBe("H3")
    expect(document.getElementById(labelIds[1] ?? "")).toHaveTextContent("Linear Algebra")
    expect(openButton).not.toHaveAccessibleName(/Dr\. Ivanova/)
    expect(openButton).not.toHaveAccessibleName(/Schedule conflict/)

    rerender(
      <I18nextProvider i18n={instance}>
        <LessonCard
          lesson={makeLesson()}
          isConflict={false}
          isCurrent
          onDelete={vi.fn()}
          getLessonTypeColor={() => "#6366f1"}
          getLessonTypeLabel={(value) => value ?? "Lesson"}
        />
      </I18nextProvider>
    )

    const cardRoot = document.getElementById("lesson-card-lesson-1")
    expect(cardRoot).toHaveAttribute("aria-current", "time")
    expect(cardRoot).not.toHaveAttribute("role")
  })
})
