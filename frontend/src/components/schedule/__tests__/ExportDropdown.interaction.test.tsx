import type { RefObject } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type ExportResult = { success: boolean; error?: string }

const exportMocks = vi.hoisted(() => ({
  png: vi.fn<(element: HTMLElement) => Promise<ExportResult>>(() =>
    Promise.resolve({ success: true })
  ),
  pdf: vi.fn<(element: HTMLElement, title?: string) => Promise<ExportResult>>(() =>
    Promise.resolve({ success: true })
  ),
}))

vi.mock("@/utils/scheduleExport", () => ({
  exportScheduleAsPng: exportMocks.png,
  exportScheduleAsPdf: exportMocks.pdf,
}))

vi.mock("@/app/logger", () => ({ logError: vi.fn() }))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { logError } from "@/app/logger"
import { ExportDropdown } from "@/components/schedule/ExportDropdown"
import { deferred } from "@/tests/helpers/testHarness"

const CALENDAR_URL =
  "https://calendar.google.com/calendar/r/eventedit?action=TEMPLATE" +
  "&text=Algebra&dates=20261027T091500%2F20261027T104500" +
  "&location=B-202&details=Lecture&ctz=Europe%2FIstanbul"

const DEFAULT_CALENDAR_REASON =
  "Calendar export is unavailable. Check the selected group, week, schedule and campus time zone."

function createDistinctGridRef(label: string): RefObject<HTMLElement | null> {
  const element = document.createElement("div")
  element.textContent = label
  return { current: element }
}

const getTrigger = () => screen.getByRole("button", { name: "Export" })

describe("ExportDropdown interactions", () => {
  beforeEach(() => {
    exportMocks.png.mockReset()
    exportMocks.png.mockResolvedValue({ success: true })
    exportMocks.pdf.mockReset()
    exportMocks.pdf.mockResolvedValue({ success: true })
    vi.mocked(logError).mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("closes the menu on Escape even when every export option is disabled", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown />)

    await user.tab()
    expect(getTrigger()).toHaveFocus()

    await user.keyboard("{Enter}")
    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(getTrigger()).toHaveFocus()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(getTrigger()).toHaveFocus()
  })

  it("prevents default scrolling when navigating menu items with arrow keys", async () => {
    const user = userEvent.setup()
    render(
      <ExportDropdown gridRef={createDistinctGridRef("grid")} googleCalendarUrl={CALENDAR_URL} />
    )

    await user.click(getTrigger())
    const pdfItem = screen.getByRole("menuitem", { name: "PDF document" })
    expect(pdfItem).toHaveFocus()

    const downEvent = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(pdfItem, downEvent)

    expect(downEvent.defaultPrevented).toBe(true)
    expect(screen.getByRole("menuitem", { name: "Image (PNG)" })).toHaveFocus()
  })

  it("restores focus to the export trigger when a pending export finishes after the disabled item drops focus", async () => {
    const user = userEvent.setup()
    const exportResult = deferred<ExportResult>()
    exportMocks.pdf.mockImplementationOnce(() => exportResult.promise)

    render(<ExportDropdown gridRef={createDistinctGridRef("grid")} />)
    await user.click(getTrigger())

    const pdfItem = screen.getByRole("menuitem", { name: "PDF document" })
    await user.click(pdfItem)
    await waitFor(() => expect(exportMocks.pdf).toHaveBeenCalledTimes(1))

    act(() => {
      pdfItem.blur()
    })
    expect(document.activeElement).toBe(document.body)
    expect(screen.getByRole("menu")).toBeInTheDocument()

    exportResult.resolve({ success: true })
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    expect(getTrigger()).toHaveFocus()
  })

  it("does not steal focus when the user focuses another control after the disabled item drops focus during export", async () => {
    const user = userEvent.setup()
    const exportResult = deferred<ExportResult>()
    exportMocks.pdf.mockImplementationOnce(() => exportResult.promise)

    render(
      <>
        <ExportDropdown gridRef={createDistinctGridRef("grid")} />
        <button type="button">Next control</button>
      </>
    )

    await user.click(getTrigger())
    const pdfItem = screen.getByRole("menuitem", { name: "PDF document" })
    await user.click(pdfItem)
    await waitFor(() => expect(exportMocks.pdf).toHaveBeenCalledTimes(1))

    const nextControl = screen.getByRole("button", { name: "Next control" })
    act(() => {
      pdfItem.blur()
      nextControl.focus()
    })
    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(nextControl).toHaveFocus()

    exportResult.resolve({ success: true })
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    expect(nextControl).toHaveFocus()
  })

  it("re-enables the exported format when the menu is reopened after completion", async () => {
    const user = userEvent.setup()
    const exportResult = deferred<ExportResult>()
    exportMocks.pdf.mockImplementationOnce(() => exportResult.promise)

    render(<ExportDropdown gridRef={createDistinctGridRef("grid")} />)
    await user.click(getTrigger())

    const pdfItem = screen.getByRole("menuitem", { name: "PDF document" })
    await user.click(pdfItem)
    expect(pdfItem).toBeDisabled()
    await waitFor(() => expect(exportMocks.pdf).toHaveBeenCalledTimes(1))

    exportResult.resolve({ success: true })
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())

    await user.click(getTrigger())
    expect(screen.getByRole("menuitem", { name: "PDF document" })).toBeEnabled()
  })

  it("exports PNG from the latest grid element after a ref update", async () => {
    const user = userEvent.setup()
    const firstRef = createDistinctGridRef("grid-1")
    const secondRef = createDistinctGridRef("grid-2")

    const { rerender } = render(<ExportDropdown gridRef={firstRef} />)
    rerender(<ExportDropdown gridRef={secondRef} />)

    await user.click(getTrigger())
    await user.click(screen.getByRole("menuitem", { name: "Image (PNG)" }))

    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    expect(exportMocks.png).toHaveBeenCalledTimes(1)
    expect(exportMocks.png.mock.calls[0]?.[0]).toBe(secondRef.current)
  })

  it("exports PDF from the latest grid element after a ref update without logging errors on success", async () => {
    const user = userEvent.setup()
    const firstRef = createDistinctGridRef("grid-1")
    const secondRef = createDistinctGridRef("grid-2")

    const { rerender } = render(<ExportDropdown gridRef={firstRef} />)
    rerender(<ExportDropdown gridRef={secondRef} />)

    await user.click(getTrigger())
    await user.click(screen.getByRole("menuitem", { name: "PDF document" }))

    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    expect(exportMocks.pdf).toHaveBeenCalledTimes(1)
    expect(exportMocks.pdf.mock.calls[0]?.[0]).toBe(secondRef.current)
    expect(exportMocks.pdf.mock.calls[0]?.[1]).toBe("Schedule")
    expect(logError).not.toHaveBeenCalled()
  })

  it("only prevents default pointerdown on the trigger when the menu is already open", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown gridRef={createDistinctGridRef("grid")} />)

    const trigger = getTrigger()
    expect(fireEvent.pointerDown(trigger)).toBe(true)

    await user.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(fireEvent.pointerDown(trigger)).toBe(false)
  })

  it("closes an idle menu when focus leaves without a related target", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown gridRef={createDistinctGridRef("grid")} />)

    await user.click(getTrigger())
    const menu = screen.getByRole("menu")

    fireEvent.focusOut(menu, { relatedTarget: null })
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("closes the menu immediately when focus moves to an external control during a pending export", async () => {
    const user = userEvent.setup()
    const exportResult = deferred<ExportResult>()
    exportMocks.pdf.mockImplementationOnce(() => exportResult.promise)

    render(
      <>
        <ExportDropdown gridRef={createDistinctGridRef("grid")} />
        <button type="button">Next control</button>
      </>
    )

    await user.click(getTrigger())
    await user.click(screen.getByRole("menuitem", { name: "PDF document" }))
    await waitFor(() => expect(exportMocks.pdf).toHaveBeenCalledTimes(1))

    fireEvent.focusOut(screen.getByRole("menu"), {
      relatedTarget: screen.getByRole("button", { name: "Next control" }),
    })
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()

    await act(async () => {
      exportResult.resolve({ success: true })
    })
  })

  it("exposes the unavailable calendar reason only on the calendar item while open without a URL", async () => {
    const user = userEvent.setup()
    const gridRef = createDistinctGridRef("grid")

    const { rerender } = render(<ExportDropdown gridRef={gridRef} />)
    expect(screen.queryByText(DEFAULT_CALENDAR_REASON)).not.toBeInTheDocument()

    await user.click(getTrigger())
    const reasonEl = screen.getByText(DEFAULT_CALENDAR_REASON)
    const pdfItem = screen.getByRole("menuitem", { name: "PDF document" })
    const pngItem = screen.getByRole("menuitem", { name: "Image (PNG)" })
    const calendarItem = screen.getByRole("menuitem", {
      name: "Google Calendar: first lesson of filtered week",
    })

    expect(calendarItem).toHaveAttribute("aria-describedby", reasonEl.id)
    expect(calendarItem).toHaveAccessibleDescription(DEFAULT_CALENDAR_REASON)
    expect(calendarItem).toHaveAttribute("title", DEFAULT_CALENDAR_REASON)

    expect(pdfItem).not.toHaveAttribute("aria-describedby")
    expect(pdfItem).not.toHaveAttribute("title")
    expect(pngItem).not.toHaveAttribute("aria-describedby")
    expect(pngItem).not.toHaveAttribute("title")

    rerender(<ExportDropdown gridRef={gridRef} googleCalendarUrl={CALENDAR_URL} />)
    expect(screen.queryByText(DEFAULT_CALENDAR_REASON)).not.toBeInTheDocument()
    expect(calendarItem).not.toHaveAttribute("aria-describedby")
    expect(calendarItem).not.toHaveAttribute("title")
    expect(pdfItem).not.toHaveAttribute("aria-describedby")
    expect(pdfItem).not.toHaveAttribute("title")
    expect(pngItem).not.toHaveAttribute("aria-describedby")
    expect(pngItem).not.toHaveAttribute("title")
  })
})

describe("ExportDropdown failed export", () => {
  beforeEach(() => {
    exportMocks.png.mockReset()
    exportMocks.pdf.mockReset()
  })

  it.each([
    ["PDF document", exportMocks.pdf],
    ["Image (PNG)", exportMocks.png],
  ])("says that the %s failed, until the next try or the close button", async (item, exporter) => {
    exporter
      .mockResolvedValueOnce({ success: false, error: "tainted canvas" })
      .mockRejectedValueOnce(new Error("chunk failed"))
      .mockResolvedValue({ success: true })
    const user = userEvent.setup()
    render(<ExportDropdown gridRef={createDistinctGridRef("grid")} />)
    const run = async () => {
      await user.click(getTrigger())
      await user.click(screen.getByRole("menuitem", { name: item }))
    }
    const message = "Failed to export schedule"

    await run()
    expect(await screen.findByRole("alert")).toHaveTextContent(message)
    expect(screen.getByRole("alert")).not.toHaveTextContent("tainted canvas")

    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await run()
    expect(await screen.findByRole("alert")).toHaveTextContent(message)

    await run()
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
  })
})
