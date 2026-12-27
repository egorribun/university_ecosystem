import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { EditConflictNotice, type ConflictField } from "@/components/feedback/EditConflictNotice"
import type { EditConflictState } from "@/hooks/useEditConflict"
import i18n from "@/i18n/config"
import { checkA11y } from "@/tests/axeTest"

type Latest = { title: string }

const describeLatest = (latest: Latest): ConflictField[] => [
  { label: "Title", value: latest.title, changed: true },
  { label: "Speaker", value: "Dr. Orlova", changed: false },
  { label: "Room", value: "", changed: false },
  { label: "Type", value: "", changed: true },
  { label: "Image", value: "/static/poster.jpg", changed: false, image: true },
]

const SHOWN: EditConflictState<Latest> = { status: "shown", latest: { title: "Their title" } }

type Props = Parameters<typeof EditConflictNotice<Latest>>[0]

function renderNotice(props: Partial<Props> & Pick<Props, "conflict">) {
  const handlers = { onShow: vi.fn(), onUseLatest: vi.fn(), onSaveAnyway: vi.fn() }
  const element = (next: Partial<Props> & Pick<Props, "conflict">) => (
    <EditConflictNotice<Latest> describe={describeLatest} busy={false} {...handlers} {...next} />
  )
  const view = render(element(props))
  return {
    ...view,
    ...handlers,
    update: (next: Partial<Props> & Pick<Props, "conflict">) => view.rerender(element(next)),
  }
}

describe("EditConflictNotice", () => {
  it.each([
    [
      "en",
      "This was changed while you were editing",
      "Nothing was saved. What you typed is still in the form.",
      "Show the new version",
    ],
    [
      "ru",
      "Запись изменили, пока вы её редактировали",
      "Ничего не сохранено. Всё, что вы ввели, осталось в форме.",
      "Показать новую версию",
    ],
  ])("says in %s what happened and takes the focus", async (language, title, message, show) => {
    await i18n.changeLanguage(language)
    const user = userEvent.setup()
    const view = renderNotice({ conflict: { status: "refused", refused: "v1" } })

    expect(screen.getByRole("alert")).toHaveTextContent(title + message)
    const section = screen.getByRole("region", { name: title })
    expect(section).toHaveFocus()

    await user.click(screen.getByRole("button", { name: show }))
    expect(view.onShow).toHaveBeenCalledOnce()
    await checkA11y(view.container)
  })

  it("keeps the focus on the button while the new version loads or fails", () => {
    const view = renderNotice({ conflict: { status: "refused", refused: "v1" } })
    const show = screen.getByRole("button", { name: "Show the new version" })
    show.focus()

    view.update({ conflict: { status: "loading", refused: "v1" } })
    expect(show).toHaveFocus()
    expect(show).toHaveAttribute("aria-busy", "true")

    view.update({ conflict: { status: "failed", refused: "v1" } })
    expect(show).toHaveFocus()
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The new version could not be loaded. Check your connection and try again."
    )
  })

  it("shows the new version before offering to take it or to save over it", async () => {
    const user = userEvent.setup()
    const view = renderNotice({ conflict: SHOWN })

    expect(screen.getByRole("heading", { name: "The new version" })).toHaveFocus()
    const terms = screen.getAllByRole("term").map((term) => term.textContent)
    // An empty field nobody changed is left out; a cleared one is shown.
    expect(terms).toEqual(["Title(changed)", "Speaker", "Type(changed)", "Image"])
    const values = screen.getAllByRole("definition")
    expect(values[0]).toHaveTextContent("Their title")
    expect(values[2]).toHaveTextContent("Empty")
    // Stored paths are served by the image proxy of the API, not by the web app.
    const image = within(values[3]!).getByRole("img", { name: "Image of the new version" })
    expect(image.getAttribute("src")).toMatch(/\/api\/v1\/img\/static\/poster\.jpg$/)
    expect(screen.queryByText(/another field was changed/)).not.toBeInTheDocument()

    await user.click(
      screen.getByRole("button", { name: "Discard my changes and use the new version" })
    )
    await user.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(view.onUseLatest).toHaveBeenCalledExactlyOnceWith({ title: "Their title" })
    expect(view.onSaveAnyway).toHaveBeenCalledExactlyOnceWith({ title: "Their title" })
    await checkA11y(view.container)
  })

  it("says so when none of the shown fields differs", () => {
    renderNotice({
      conflict: SHOWN,
      describe: () => [{ label: "Title", value: "Same", changed: false }],
    })

    expect(
      screen.getByText("The fields shown here are the same: another field was changed.")
    ).toBeInTheDocument()
  })

  it("blocks both choices while a save is running", () => {
    renderNotice({ conflict: SHOWN, busy: true })

    expect(
      screen.getByRole("button", { name: "Discard my changes and use the new version" })
    ).toBeDisabled()
    expect(screen.getByRole("button", { name: /Save my changes anyway/ })).toHaveAttribute(
      "aria-busy",
      "true"
    )
  })

  it("blocks only saving over the new version when saveDisabled is true", () => {
    renderNotice({ conflict: SHOWN, saveDisabled: true })

    expect(
      screen.getByRole("button", { name: "Discard my changes and use the new version" })
    ).toBeEnabled()
    expect(screen.getByRole("button", { name: "Save my changes anyway" })).toBeDisabled()
  })

  it("announces that the form holds the new version and moves the focus to it", async () => {
    const view = renderNotice({ conflict: SHOWN })

    view.update({ conflict: { status: "replaced" } })

    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("The form now holds the new version.")
    expect(status.parentElement).toHaveFocus()
    await checkA11y(view.container)
  })
})
