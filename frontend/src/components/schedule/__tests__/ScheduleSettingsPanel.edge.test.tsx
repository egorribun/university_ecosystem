import { createRef, type ReactNode, type RefObject } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import commonEn from "@/i18n/locales/en/common.json"
import scheduleEn from "@/i18n/locales/en/schedule.json"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/schedule/ExportDropdown", () => ({
  ExportDropdown: ({ gridRef }: { gridRef?: RefObject<HTMLElement | null> }) => (
    <button type="button" disabled={!gridRef?.current}>
      Export visual
    </button>
  ),
}))

import { ScheduleSettingsPanel } from "@/components/schedule/ScheduleSettingsPanel"

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function renderWithLazyI18n(ui: ReactNode) {
  const i18n = createLazyI18n({
    en: {
      schedule: scheduleEn,
      common: commonEn,
    },
  })
  const view = render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
  return {
    ...view,
    rerenderWithI18n: (nextUi: ReactNode) =>
      view.rerender(<I18nextProvider i18n={i18n}>{nextUi}</I18nextProvider>),
  }
}

describe("ScheduleSettingsPanel edge behavior", () => {
  beforeEach(() => {
    useScheduleUIStore.getState().resetPreferences()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("loads schedule and common namespaces lazily and exposes dialog description and section headings", () => {
    renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    const dialog = screen.getByRole("dialog", { name: "Schedule settings" })
    expect(dialog).toHaveAttribute("aria-modal", "true")
    expect(dialog).toHaveAccessibleDescription("Schedule settings")
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Week navigation" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Week parity" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Export" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Visible days" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Settings" })).toBeInTheDocument()
  })

  it("renders the automatic parity status banner only when currentParity is null", () => {
    const { rerenderWithI18n } = renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="even"
        setCurrentParity={vi.fn()}
      />
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity={null}
        setCurrentParity={vi.fn()}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent(
      "Campus timezone unavailable; showing all parity weeks"
    )
  })

  it("invokes the latest onClose handler after rerender for both close button and Escape", async () => {
    const user = userEvent.setup()
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const thirdClose = vi.fn()

    const { rerenderWithI18n } = renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={firstClose}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={secondClose}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()

    rerenderWithI18n(
      <ScheduleSettingsPanel
        open
        onClose={thirdClose}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
      />
    )

    fireEvent.keyDown(document, { key: "Escape" })
    expect(thirdClose).toHaveBeenCalledTimes(1)
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()
  })

  it("returns to the current week via the offset button and forwards gridRef to export controls", async () => {
    const user = userEvent.setup()
    const gridRef = createRef<HTMLDivElement>()
    gridRef.current = document.createElement("div")

    renderWithLazyI18n(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={WEEKDAYS}
        currentParity="odd"
        setCurrentParity={vi.fn()}
        gridRef={gridRef}
      />
    )

    expect(screen.getByRole("button", { name: "Export visual" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: scheduleEn.toolbar.nextWeek }))
    expect(useScheduleUIStore.getState().weekOffset).toBe(1)

    const offsetButton = screen.getByRole("button", { name: /\+1/ })
    await user.click(offsetButton)
    expect(useScheduleUIStore.getState().weekOffset).toBe(0)
    expect(screen.getByRole("button", { name: scheduleEn.toolbar.thisWeek })).toBeInTheDocument()
  })
})
