import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      typeof options?.offset === "string" ? `${key}:${options.offset}` : key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/hooks/useFocusTrap", () => ({ default: () => null }))
vi.mock("@/components/schedule/ExportDropdown", () => ({
  ExportDropdown: () => <div data-testid="export-dropdown" />,
}))

const storeState = {
  weekOffset: 1,
  hiddenWeekdays: [1],
  showPastLessons: false,
  compactMode: true,
}
const actions = {
  toggleWeekday: vi.fn(),
  togglePastLessons: vi.fn(),
  toggleCompactMode: vi.fn(),
  nextWeek: vi.fn(),
  previousWeek: vi.fn(),
  goToCurrentWeek: vi.fn(),
}

vi.mock("@/stores/scheduleUIStore", () => ({
  useWeekOffset: () => storeState.weekOffset,
  useHiddenWeekdays: () => storeState.hiddenWeekdays,
  useScheduleDisplayPreferences: () => ({
    showPastLessons: storeState.showPastLessons,
    compactMode: storeState.compactMode,
  }),
  useScheduleUIActions: () => actions,
}))

import { ScheduleSettingsPanel } from "../ScheduleSettingsPanel"

describe("ScheduleSettingsPanel closure paths", () => {
  it("covers navigation, parity, hidden days, toggles, and both week-offset signs", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const setCurrentParity = vi.fn()
    const { baseElement, rerender } = render(
      <ScheduleSettingsPanel
        open
        onClose={onClose}
        weekdayLabels={["Monday", "Tuesday", "Wednesday"]}
        currentParity="even"
        setCurrentParity={setCurrentParity}
      />
    )

    const positiveWeek = screen.getByRole("button", { name: "schedule:toolbar.weekOffset:+1" })
    expect(positiveWeek).toHaveClass("bg-surface", "border-border-subtle", "min-h-11")
    for (const name of [
      "schedule:toolbar.prevWeek",
      "schedule:toolbar.nextWeek",
      "schedule:toolbar.goToToday",
    ]) {
      expect(screen.getByRole("button", { name })).toHaveClass("min-h-11", "min-w-11")
    }
    const compactToggle = screen.getByRole("checkbox", { name: "schedule:settings.compactMode" })
    const pastToggle = screen.getByRole("checkbox", { name: "schedule:settings.showPast" })
    expect(compactToggle).toBeChecked()
    expect(compactToggle).toHaveClass("checked:bg-brand-solid")
    expect(pastToggle).not.toBeChecked()
    expect(pastToggle).toHaveClass("checked:bg-brand-solid")
    expect(screen.getByRole("button", { name: "Monday" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Tuesday" })).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByRole("button", { name: "Tuesday" })).not.toHaveClass("opacity-50")
    expect(screen.getByRole("button", { name: "Monday" }).querySelector("svg")).toHaveClass(
      "text-brand"
    )
    expect(screen.getByRole("button", { name: "Tuesday" }).querySelector("svg")).toHaveClass(
      "text-text-tertiary"
    )
    expect(
      screen.getByRole("button", { name: "schedule:parity.even" }).querySelector("span")
    ).toBeNull()
    expect(screen.getByRole("button", { name: "schedule:parity.even" })).toHaveClass(
      "bg-brand-solid",
      "text-on-brand"
    )
    expect(screen.getByRole("button", { name: "schedule:parity.odd" })).toHaveClass(
      "bg-surface",
      "border-border-subtle"
    )

    await user.click(screen.getByRole("button", { name: "schedule:toolbar.prevWeek" }))
    await user.click(screen.getByRole("button", { name: "schedule:toolbar.nextWeek" }))
    await user.click(screen.getByRole("button", { name: "schedule:toolbar.goToToday" }))
    await user.click(screen.getByRole("button", { name: "schedule:parity.odd" }))
    await user.click(screen.getByRole("button", { name: "schedule:parity.even" }))
    await user.click(screen.getByRole("button", { name: "Monday" }))
    await user.click(screen.getByRole("button", { name: "Tuesday" }))
    await user.click(screen.getByRole("checkbox", { name: "schedule:settings.compactMode" }))
    await user.click(screen.getByRole("checkbox", { name: "schedule:settings.showPast" }))
    fireEvent.click(baseElement.querySelector("div.absolute.inset-0")!)

    expect(actions.previousWeek).toHaveBeenCalledOnce()
    expect(actions.nextWeek).toHaveBeenCalledOnce()
    expect(actions.goToCurrentWeek).toHaveBeenCalledOnce()
    expect(actions.toggleWeekday).toHaveBeenNthCalledWith(1, 0)
    expect(actions.toggleWeekday).toHaveBeenNthCalledWith(2, 1)
    expect(actions.toggleCompactMode).toHaveBeenCalledOnce()
    expect(actions.togglePastLessons).toHaveBeenCalledOnce()
    expect(setCurrentParity).toHaveBeenCalledWith("odd")
    expect(setCurrentParity).toHaveBeenCalledWith("even")
    expect(onClose).toHaveBeenCalledOnce()

    storeState.weekOffset = -1
    rerender(
      <ScheduleSettingsPanel
        open
        onClose={onClose}
        weekdayLabels={["Monday", "Tuesday", "Wednesday"]}
        currentParity="odd"
        setCurrentParity={setCurrentParity}
      />
    )
    const negativeWeek = screen.getByRole("button", { name: "schedule:toolbar.weekOffset:-1" })
    expect(negativeWeek).toHaveClass("bg-surface", "border-border-subtle")

    storeState.weekOffset = 0
    rerender(
      <ScheduleSettingsPanel
        open
        onClose={onClose}
        weekdayLabels={["Monday", "Tuesday", "Wednesday"]}
        currentParity="odd"
        setCurrentParity={setCurrentParity}
      />
    )
    const currentWeek = screen.getByRole("button", { name: "schedule:toolbar.thisWeek" })
    expect(currentWeek).toHaveClass("bg-brand-solid", "text-on-brand")
    expect(
      screen.queryByRole("button", { name: "schedule:toolbar.goToToday" })
    ).not.toBeInTheDocument()
  })

  it("styles a hidden weekday toggle muted and a visible one as a filled surface", () => {
    // Tuesday (index 1) is the only hidden weekday in the mocked store.
    render(
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={["Monday", "Tuesday", "Wednesday"]}
        currentParity="even"
        setCurrentParity={vi.fn()}
      />
    )

    const hidden = screen.getByRole("button", { name: "Tuesday" })
    expect(hidden).toHaveAttribute("aria-pressed", "false")
    expect(hidden).toHaveClass("bg-transparent", "text-text-tertiary")
    for (const filledClass of ["bg-surface", "text-text-primary", "hover:bg-surface-hover"]) {
      expect(hidden).not.toHaveClass(filledClass)
    }

    for (const name of ["Monday", "Wednesday"]) {
      const visible = screen.getByRole("button", { name })
      expect(visible).toHaveAttribute("aria-pressed", "true")
      expect(visible).toHaveClass("bg-surface", "text-text-primary", "hover:bg-surface-hover")
      for (const mutedClass of ["bg-transparent", "text-text-tertiary"]) {
        expect(visible).not.toHaveClass(mutedClass)
      }
    }
  })
})
