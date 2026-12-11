import { afterEach, describe, expect, it, vi } from "vitest"
import type { jsPDF } from "jspdf"

vi.mock("@/assets/fonts/onest-latin-cyrillic-400.ttf?url", () => ({
  default: "/assets/onest-latin-cyrillic-400.ttf",
}))

import { registerPdfFont } from "../pdfFont"

describe("registerPdfFont", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("handles timeout abort without leaving an unhandled fetch rejection", async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"))
          })
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const pdf = {
      addFileToVFS: vi.fn(),
      addFont: vi.fn(),
      setFont: vi.fn(),
    } as unknown as jsPDF

    const pending = registerPdfFont(pdf, "Activity")
    const caught = pending.catch((error: unknown) => error)

    // Allow the dynamic font URL import microtask to settle so loadPdfFont schedules its timer.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(10_000)
    const result = await caught

    expect(result).toBeInstanceOf(Error)
    expect(pdf.addFileToVFS).not.toHaveBeenCalled()
  })
})
