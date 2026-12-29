import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import { EditConflictNotice, type ConflictField } from "@/components/feedback/EditConflictNotice"
import { createI18nInstance } from "@/i18n/config"

type Latest = { title: string }
type Props = Parameters<typeof EditConflictNotice<Latest>>[0]

const describeLatest = (latest: Latest): ConflictField[] => [
  { label: "Title", value: latest.title, changed: true },
]

const REFUSED: Props["conflict"] = { status: "refused", refused: "v1" }
const LOADING: Props["conflict"] = { status: "loading", refused: "v1" }
const FAILED: Props["conflict"] = { status: "failed", refused: "v1" }
const SHOWN: Props["conflict"] = { status: "shown", latest: { title: "Their title" } }
const LOAD_FAILED = "The new version could not be loaded. Check your connection and try again."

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

describe("EditConflictNotice edge cases", () => {
  it("hides the load failure message outside the failed state", () => {
    const view = renderNotice({ conflict: REFUSED })
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument()

    view.update({ conflict: LOADING })
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument()

    view.update({ conflict: SHOWN })
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument()
  })

  it("explains what saving anyway writes over the new version", () => {
    renderNotice({ conflict: SHOWN })

    expect(
      screen.getByText("Saving your changes writes only what you changed over the new version.")
    ).toBeInTheDocument()
  })

  it("does not submit an enclosing form when any action button is clicked", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const onShow = vi.fn()
    const onUseLatest = vi.fn()
    const onSaveAnyway = vi.fn()

    const renderInForm = (conflict: Props["conflict"]) => (
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
      >
        <EditConflictNotice<Latest>
          conflict={conflict}
          describe={describeLatest}
          busy={false}
          onShow={onShow}
          onUseLatest={onUseLatest}
          onSaveAnyway={onSaveAnyway}
        />
      </form>
    )

    const view = render(renderInForm(REFUSED))
    await user.click(screen.getByRole("button", { name: "Show the new version" }))
    expect(onShow).toHaveBeenCalledOnce()
    expect(onSubmit).not.toHaveBeenCalled()

    view.rerender(renderInForm(SHOWN))
    await user.click(
      screen.getByRole("button", { name: "Discard my changes and use the new version" })
    )
    await user.click(screen.getByRole("button", { name: "Save my changes anyway" }))
    expect(onUseLatest).toHaveBeenCalledExactlyOnceWith({ title: "Their title" })
    expect(onSaveAnyway).toHaveBeenCalledExactlyOnceWith({ title: "Their title" })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("clears the loading state and allows retrying after a failed load", async () => {
    const user = userEvent.setup()
    const view = renderNotice({ conflict: REFUSED })
    view.update({ conflict: LOADING })
    view.update({ conflict: FAILED })

    const show = screen.getByRole("button", { name: "Show the new version" })
    expect(show).not.toHaveAttribute("aria-busy")

    await user.click(show)
    expect(view.onShow).toHaveBeenCalledOnce()
  })

  it("shows Empty instead of an image when an image field was cleared", () => {
    renderNotice({
      conflict: SHOWN,
      describe: () => [{ label: "Image", value: "", changed: true, image: true }],
    })

    expect(screen.getByRole("definition")).toHaveTextContent("Empty")
    expect(screen.queryByRole("img")).not.toBeInTheDocument()
  })

  it("moves focus to the status notice when replaced directly from refused", () => {
    const view = renderNotice({ conflict: REFUSED })
    screen.getByRole("button", { name: "Show the new version" }).focus()

    view.update({ conflict: { status: "replaced" } })

    expect(screen.getByRole("status").parentElement).toHaveFocus()
  })

  it("renders translated copy from the common namespace under a different provider defaultNS", () => {
    const handlers = { onShow: vi.fn(), onUseLatest: vi.fn(), onSaveAnyway: vi.fn() }
    render(
      <I18nextProvider i18n={createI18nInstance("en")} defaultNS="news">
        <EditConflictNotice<Latest>
          conflict={{ status: "replaced" }}
          describe={describeLatest}
          busy={false}
          {...handlers}
        />
      </I18nextProvider>
    )

    expect(screen.getByRole("status")).toHaveTextContent("The form now holds the new version.")
  })
})
