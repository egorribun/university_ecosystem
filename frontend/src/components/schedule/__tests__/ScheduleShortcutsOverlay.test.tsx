import { render, screen, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
const mediaState = vi.hoisted(() => ({ prefersReduced: true }))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => mediaState.prefersReduced }))

import { ScheduleShortcutsOverlay } from "@/components/schedule/ScheduleShortcutsOverlay"

const baseProps = { open: true, onClose: vi.fn() }

describe("ScheduleShortcutsOverlay", () => {
  it("renders nothing when closed", () => {
    render(<ScheduleShortcutsOverlay {...baseProps} open={false} />)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("renders the dialog with title and shortcut rows when open", () => {
    render(<ScheduleShortcutsOverlay {...baseProps} />)
    const dialog = screen.getByRole("dialog", { name: "schedule:shortcuts.title" })
    expect(dialog).toHaveClass("w-full", "max-w-[24rem]")
    expect(screen.getByRole("heading", { name: "schedule:shortcuts.title" })).toBeInTheDocument()
    expect(screen.getByText("schedule:shortcuts.arrowNav")).toBeInTheDocument()
    expect(screen.getByText("schedule:shortcuts.today")).toBeInTheDocument()
    expect(screen.getByText("Enter")).toBeInTheDocument()
    expect(screen.getByText("Esc")).toBeInTheDocument()
  })

  it("keeps the header sticky and scrolls the shortcuts dialog within the viewport", () => {
    render(<ScheduleShortcutsOverlay {...baseProps} />)

    const dialog = screen.getByRole("dialog", { name: "schedule:shortcuts.title" })
    const heading = screen.getByRole("heading", { name: "schedule:shortcuts.title" })
    const header = screen.getByRole("button", { name: "common:buttons.close" }).parentElement!
    const list = dialog.querySelector("dl")!

    expectBaseUtility(dialog, "max-height", "calc(100dvh - 2rem)")
    expectBaseUtility(dialog, "overflow-y", "auto")
    expect(dialog).toHaveClass("max-h-[calc(100dvh-2rem)]", "overflow-y-auto")
    expect(dialog).not.toHaveClass("overflow-hidden")
    expect(header).toContainElement(heading)
    expect(header).toHaveClass("sticky", "top-0")
    expectBaseUtility(header, "position", "sticky")
    expect(dialog).toContainElement(list)
    expect(dialog.querySelector('[role="region"]')).toBeNull()
  })

  it("uses the spring transition when reduced motion is disabled", () => {
    mediaState.prefersReduced = false
    try {
      render(<ScheduleShortcutsOverlay {...baseProps} />)
      expect(screen.getByRole("dialog")).toBeInTheDocument()
    } finally {
      mediaState.prefersReduced = true
    }
  })

  it("provides a 44px close target that dismisses the dialog", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ScheduleShortcutsOverlay {...baseProps} onClose={onClose} />)
    const close = screen.getByRole("button", { name: "common:buttons.close" })
    expect(close).toHaveClass("min-h-[44px]", "min-w-[44px]", "shrink-0")
    await user.click(close)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("fires onClose when the backdrop is clicked", () => {
    const onClose = vi.fn()
    const { baseElement } = render(<ScheduleShortcutsOverlay {...baseProps} onClose={onClose} />)
    const backdrop = baseElement.querySelector('div[aria-hidden="true"]')
    expect(backdrop).not.toBeNull()
    fireEvent.click(backdrop!)
    expect(onClose).toHaveBeenCalled()
  })

  it("fires onClose when the focus trap deactivates on Escape", () => {
    const onClose = vi.fn()
    render(<ScheduleShortcutsOverlay {...baseProps} onClose={onClose} />)

    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledOnce()
  })
})
