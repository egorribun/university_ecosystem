import type { RefObject } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type ExportResult = { success: boolean; error?: string }

const exportMocks = vi.hoisted(() => ({
  png: vi.fn<(element: HTMLElement) => Promise<ExportResult>>(),
  pdf: vi.fn<
    (
      element: HTMLElement,
      title?: string,
      opts?: unknown,
      extra?: { timeZone?: string | null }
    ) => Promise<ExportResult>
  >(),
}))

vi.mock("@/utils/scheduleExport", () => ({
  exportScheduleAsPng: exportMocks.png,
  exportScheduleAsPdf: exportMocks.pdf,
}))

vi.mock("@/app/logger", () => ({ logError: vi.fn() }))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { ExportDropdown } from "@/components/schedule/ExportDropdown"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { deferred } from "@/tests/helpers/testHarness"

function makeGridRef(): RefObject<HTMLElement | null> {
  return { current: document.createElement("div") }
}

function TimedExport({
  timeZone,
  gridRef,
}: {
  timeZone: string
  gridRef: RefObject<HTMLElement | null>
}) {
  return (
    <CampusTimezoneProvider timeZone={timeZone}>
      <ExportDropdown gridRef={gridRef} />
    </CampusTimezoneProvider>
  )
}

describe("ExportDropdown contracts", () => {
  beforeEach(() => {
    exportMocks.png.mockReset().mockResolvedValue({ success: true })
    exportMocks.pdf.mockReset().mockResolvedValue({ success: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("uses the updated campus timezone when exporting PDF after a zone change", async () => {
    const user = userEvent.setup()
    const gridRef = makeGridRef()
    const { rerender } = render(<TimedExport timeZone="UTC" gridRef={gridRef} />)

    rerender(<TimedExport timeZone="Asia/Kamchatka" gridRef={gridRef} />)

    await user.click(screen.getByRole("button", { name: "Export" }))
    await user.click(screen.getByRole("menuitem", { name: "PDF document" }))

    await waitFor(() => expect(exportMocks.pdf).toHaveBeenCalledOnce())
    expect(exportMocks.pdf).toHaveBeenCalledWith(gridRef.current, "Schedule", undefined, {
      timeZone: "Asia/Kamchatka",
    })
  })

  it.each([
    ["PDF document", "pdf"],
    ["Image (PNG)", "png"],
  ] as const)("clears the prior %s error as soon as a retry begins", async (item, format) => {
    const user = userEvent.setup()
    const pendingRetry = deferred<ExportResult>()
    exportMocks[format]
      .mockResolvedValueOnce({ success: false, error: "boom" })
      .mockReturnValueOnce(pendingRetry.promise)

    render(<ExportDropdown gridRef={makeGridRef()} />)
    const run = async () => {
      await user.click(screen.getByRole("button", { name: "Export" }))
      await user.click(screen.getByRole("menuitem", { name: item }))
    }

    await run()
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to export schedule")

    await run()
    await waitFor(() => expect(exportMocks[format]).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      pendingRetry.resolve({ success: true })
      await pendingRetry.promise
    })
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
  })
})
