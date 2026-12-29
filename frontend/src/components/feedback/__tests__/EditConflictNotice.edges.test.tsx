import { render, screen } from "@testing-library/react"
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
