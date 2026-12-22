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

  function recordingPdf() {
    const calls: string[] = []
    const pdf = {
      addFileToVFS: vi.fn((...args: unknown[]) => calls.push(`vfs:${String(args[0])}`)),
      addFont: vi.fn((...args: unknown[]) => calls.push(`font:${args.map(String).join(",")}`)),
      setFont: vi.fn((...args: unknown[]) => calls.push(`use:${args.map(String).join(",")}`)),
    }
    return { pdf: pdf as unknown as jsPDF, mocks: pdf, calls }
  }

  it("registers the downloaded font file, base64 encoded in full, before selecting it", async () => {
    // Every byte value, repeatedly and in a scrambled order: a dropped, repeated or reordered byte changes the text.
    const bytes = Uint8Array.from({ length: 0x4000 * 3 + 5 }, (_, index) => (index * 31 + 7) % 256)
    const fetchMock = vi.fn(async () => new Response(bytes))
    vi.stubGlobal("fetch", fetchMock)
    const { pdf, mocks, calls } = recordingPdf()

    await registerPdfFont(pdf, "Activity")

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "/assets/onest-latin-cyrillic-400.ttf",
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(mocks.addFileToVFS).toHaveBeenCalledExactlyOnceWith(
      "onest-latin-cyrillic-400.ttf",
      Buffer.from(bytes).toString("base64")
    )
    expect(calls).toEqual([
      "vfs:onest-latin-cyrillic-400.ttf",
      "font:onest-latin-cyrillic-400.ttf,OnestLatinCyrillic,normal",
      "use:OnestLatinCyrillic,normal",
    ])
  })

  it("encodes a font of a few bytes and an empty one", async () => {
    for (const bytes of [Uint8Array.of(0xff, 0x00, 0x7f), new Uint8Array(0)]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(bytes))
      )
      const { pdf, mocks } = recordingPdf()

      await registerPdfFont(pdf, "Activity")

      expect(mocks.addFileToVFS).toHaveBeenCalledExactlyOnceWith(
        "onest-latin-cyrillic-400.ttf",
        Buffer.from(bytes).toString("base64")
      )
    }
  })

  it("names the document in the load failure and registers nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("missing", { status: 404 }))
    )
    const { pdf, mocks } = recordingPdf()

    await expect(registerPdfFont(pdf, "Schedule")).rejects.toThrow(
      "Schedule PDF font could not be loaded"
    )

    expect(mocks.addFileToVFS).not.toHaveBeenCalled()
    expect(mocks.addFont).not.toHaveBeenCalled()
    expect(mocks.setFont).not.toHaveBeenCalled()
  })

  it("names the activity document when no document name is given", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("missing", { status: 404 }))
    )
    const { pdf } = recordingPdf()

    await expect(registerPdfFont(pdf)).rejects.toThrow("Activity PDF font could not be loaded")
  })

  it.each([
    ["has loaded", () => new Response(Uint8Array.of(1, 2, 3))],
    ["has failed to load", () => new Response("missing", { status: 404 })],
  ])("never aborts the request after the font %s", async (_outcome, makeResponse) => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal)
        return makeResponse()
      })
    )
    const { pdf } = recordingPdf()

    await registerPdfFont(pdf, "Activity").catch(() => undefined)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)
  })

  it("does not read a font response whose headers arrive after the deadline", async () => {
    vi.useFakeTimers()
    let deliver!: (response: Response) => void
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          deliver = resolve
        })
    )
    vi.stubGlobal("fetch", fetchMock)
    let bodyRead = false
    const late = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyRead = true
            controller.enqueue(new Uint8Array([1, 2, 3]))
            controller.close()
          },
        },
        { highWaterMark: 0 }
      )
    )
    const { pdf, mocks } = recordingPdf()

    const caught = registerPdfFont(pdf, "Activity").catch((error: unknown) => error)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(10_000)
    deliver(late)
    await vi.advanceTimersByTimeAsync(0)

    await expect(caught).resolves.toEqual(new Error("Activity PDF font load timed out"))
    expect(bodyRead).toBe(false)
    expect(mocks.addFileToVFS).not.toHaveBeenCalled()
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
    expect((result as Error).message).toBe("Activity PDF font load timed out")
    expect(pdf.addFileToVFS).not.toHaveBeenCalled()
  })
})
