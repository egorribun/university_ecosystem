import { type ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import scheduleEn from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { ScheduleShortcutsOverlay } from "@/components/schedule/ScheduleShortcutsOverlay"

function renderWithLazyI18n(ui: ReactNode) {
  const i18n = createLazyI18n({
    en: {
      schedule: scheduleEn,
    },
  })
  const view = render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
  return {
    ...view,
    rerenderWithI18n: (nextUi: ReactNode) =>
      view.rerender(<I18nextProvider i18n={i18n}>{nextUi}</I18nextProvider>),
  }
}

describe("ScheduleShortcutsOverlay edge behavior", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("loads the schedule namespace lazily and exposes accessible title, description, and shortcut labels", () => {
    renderWithLazyI18n(<ScheduleShortcutsOverlay open onClose={vi.fn()} />)

    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" })
    expect(dialog).toHaveAccessibleDescription("Keyboard shortcuts")
    expect(
      screen.getByRole("heading", { level: 2, name: "Keyboard shortcuts" })
    ).toBeInTheDocument()
    expect(screen.getByText("Navigate cells")).toBeInTheDocument()
    expect(screen.getByText("Open lesson details")).toBeInTheDocument()
    expect(screen.getByText(scheduleEn.shortcuts.edit)).toBeInTheDocument()
    expect(screen.getByText(scheduleEn.shortcuts.delete)).toBeInTheDocument()
    expect(screen.getByText(scheduleEn.shortcuts.today)).toBeInTheDocument()
    expect(screen.getByText(scheduleEn.shortcuts.help)).toBeInTheDocument()
    expect(screen.getByText("Close / Deselect")).toBeInTheDocument()
    expect(screen.getByText("E")).toBeInTheDocument()
    expect(screen.getByText("Del")).toBeInTheDocument()
    expect(screen.getByText("?")).toBeInTheDocument()
  })

  it("uses the updated onClose callback when focus trap deactivates on Escape after rerender", () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()

    const { rerenderWithI18n } = renderWithLazyI18n(
      <ScheduleShortcutsOverlay open onClose={firstClose} />
    )

    rerenderWithI18n(<ScheduleShortcutsOverlay open onClose={secondClose} />)

    fireEvent.keyDown(document, { key: "Escape" })
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()
  })
})
