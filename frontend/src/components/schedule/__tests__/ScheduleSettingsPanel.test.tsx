import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => true }))

import { ScheduleSettingsPanel } from "@/components/schedule/ScheduleSettingsPanel"

const baseProps = {
  open: true,
  onClose: vi.fn(),
  weekdayLabels: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  currentParity: "odd" as const,
  setCurrentParity: vi.fn(),
}

describe("ScheduleSettingsPanel", () => {
  it("renders nothing when closed", () => {
    render(<ScheduleSettingsPanel {...baseProps} open={false} />)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("renders the settings dialog with title, parity, and weekday toggles when open", () => {
    render(<ScheduleSettingsPanel {...baseProps} />)
    expect(screen.getByRole("dialog", { name: "schedule:settings.title" })).toBeInTheDocument()
    expect(screen.getByText("schedule:parity.odd")).toBeInTheDocument()
    expect(screen.getByText("schedule:parity.even")).toBeInTheDocument()
    expect(screen.getByText("Monday")).toBeInTheDocument()
  })

  it("keeps both parity buttons unselected and labels the automatic all-weeks state", () => {
    render(<ScheduleSettingsPanel {...baseProps} currentParity={null} />)
    expect(screen.getByText("schedule:parity.all")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "schedule:parity.odd" })).toHaveAttribute(
      "aria-pressed",
      "false"
    )
    expect(screen.getByRole("button", { name: "schedule:parity.even" })).toHaveAttribute(
      "aria-pressed",
      "false"
    )
  })

  it("fills the selected parity like a selected chip, without a sliding pill", () => {
    const parityButtons = () =>
      (["odd", "even"] as const).map((parity) =>
        screen.getByRole("button", { name: `schedule:parity.${parity}` })
      )
    const { rerender } = render(<ScheduleSettingsPanel {...baseProps} currentParity="odd" />)
    let [odd, even] = parityButtons()
    expect(odd).toHaveAttribute("aria-pressed", "true")
    expect(odd).toHaveClass("border-transparent", "bg-brand-solid", "text-on-brand")
    expect(even).toHaveClass("border-border-subtle", "bg-surface", "text-text-secondary")
    expect(even).not.toHaveClass("bg-brand-solid")
    // The label is each button's only content: no layoutId pill sits behind it.
    for (const button of [odd!, even!]) expect(button.children).toHaveLength(0)

    rerender(<ScheduleSettingsPanel {...baseProps} currentParity="even" />)
    ;[odd, even] = parityButtons()
    expect(even).toHaveAttribute("aria-pressed", "true")
    expect(even).toHaveClass("bg-brand-solid", "text-on-brand")
    expect(odd).toHaveAttribute("aria-pressed", "false")
    expect(odd).not.toHaveClass("bg-brand-solid")
  })

  it("fires onClose from the close button", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ScheduleSettingsPanel {...baseProps} onClose={onClose} />)
    await user.click(screen.getByRole("button", { name: "common:buttons.close" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("closes the export menu before Escape can close the settings dialog", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <ScheduleSettingsPanel
        {...baseProps}
        onClose={onClose}
        googleCalendarUrl="https://calendar.google.com/calendar/r/eventedit"
      />
    )
    const trigger = screen.getByRole("button", { name: "schedule:toolbar.export" })
    await user.click(trigger)
    expect(screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })).toHaveFocus()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(trigger).toHaveFocus()

    await user.keyboard("{Escape}")
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("portals the export menu inside the settings dialog outside its scroll body with fixed positioning", async () => {
    const user = userEvent.setup()
    render(
      <ScheduleSettingsPanel
        {...baseProps}
        googleCalendarUrl="https://calendar.google.com/calendar/r/eventedit"
      />
    )
    const dialog = screen.getByRole("dialog", { name: "schedule:settings.title" })
    const trigger = screen.getByRole("button", { name: "schedule:toolbar.export" })
    await user.click(trigger)

    const menu = screen.getByRole("menu")
    expect(dialog.contains(menu)).toBe(true)
    const scrollBody = dialog.querySelector(".overflow-y-auto")
    expect(scrollBody).not.toBeNull()
    expect(scrollBody!.contains(menu)).toBe(false)
    expect(menu.style.position).toBe("fixed")
  })

  it("closes the export menu on Escape without closing the dialog when all items are disabled", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ScheduleSettingsPanel {...baseProps} onClose={onClose} />)
    const trigger = screen.getByRole("button", { name: "schedule:toolbar.export" })
    await user.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("fires setCurrentParity when the even parity button is clicked", async () => {
    const user = userEvent.setup()
    const setCurrentParity = vi.fn()
    render(<ScheduleSettingsPanel {...baseProps} setCurrentParity={setCurrentParity} />)
    await user.click(screen.getByText("schedule:parity.even"))
    expect(setCurrentParity).toHaveBeenCalledWith("even")
  })
})
