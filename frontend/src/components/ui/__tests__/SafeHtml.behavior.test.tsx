// Behavioral tests for SafeHtml WASM initialization retry and stale-effect cancellation.
import { act, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const wasmMocks = vi.hoisted(() => ({
  sanitizeRichText: vi.fn<(html: string) => string>(),
  ensureWasmSanitizerInitialized: vi.fn<() => Promise<boolean>>(),
}))

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  sanitize_rich_text: wasmMocks.sanitizeRichText,
  strip_html: vi.fn((html: string) => html),
}))

vi.mock("@/utils/wasmSanitizer", () => ({
  ensureWasmSanitizerInitialized: wasmMocks.ensureWasmSanitizerInitialized,
}))

import SafeHtml from "@/components/ui/SafeHtml"

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe("SafeHtml WASM lifecycle behavior", () => {
  beforeEach(() => {
    wasmMocks.sanitizeRichText.mockReset().mockImplementation((html) => html)
    wasmMocks.ensureWasmSanitizerInitialized.mockReset().mockResolvedValue(false)
  })

  it("retries WASM initialization when html changes after a false result and upgrades once ready", async () => {
    wasmMocks.ensureWasmSanitizerInitialized
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    wasmMocks.sanitizeRichText.mockImplementation((input) => `<article>${input}</article>`)

    const { container, rerender } = render(
      <SafeHtml html="<p>First draft</p>" fallback={<p>Loading draft</p>} />
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(wasmMocks.ensureWasmSanitizerInitialized).toHaveBeenCalledTimes(1)
    expect(wasmMocks.sanitizeRichText).not.toHaveBeenCalled()
    expect(screen.getByText("Loading draft")).toBeInTheDocument()
    expect(container.querySelector("article")).toBeNull()

    rerender(<SafeHtml html="<p>Revised draft</p>" fallback={<p>Loading draft</p>} />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(wasmMocks.ensureWasmSanitizerInitialized).toHaveBeenCalledTimes(2)
    expect(wasmMocks.sanitizeRichText).toHaveBeenCalledWith("<p>Revised draft</p>")
    expect(container.querySelector("article")).toHaveTextContent("Revised draft")

    rerender(<SafeHtml html="<p>Final draft</p>" fallback={<p>Loading draft</p>} />)

    expect(wasmMocks.ensureWasmSanitizerInitialized).toHaveBeenCalledTimes(2)
    expect(container.querySelector("article")).toHaveTextContent("Final draft")
  })

  it("prevents a stale initialization from upgrading a newer html prop while still mounted", async () => {
    const init1 = createDeferred<boolean>()
    const init2 = createDeferred<boolean>()
    wasmMocks.ensureWasmSanitizerInitialized
      .mockReturnValueOnce(init1.promise)
      .mockReturnValueOnce(init2.promise)
    wasmMocks.sanitizeRichText.mockImplementation((input) => `<section>${input}</section>`)

    const { container, rerender } = render(<SafeHtml html="<em>First</em>" />)

    expect(wasmMocks.ensureWasmSanitizerInitialized).toHaveBeenCalledTimes(1)
    expect(container.querySelector("span")).toHaveTextContent("First")
    expect(container.querySelector("section")).toBeNull()

    rerender(<SafeHtml html="<em>Second</em>" />)

    expect(wasmMocks.ensureWasmSanitizerInitialized).toHaveBeenCalledTimes(2)
    expect(container.querySelector("span")).toHaveTextContent("Second")

    await act(async () => {
      init2.resolve(false)
      await init2.promise
    })

    expect(wasmMocks.sanitizeRichText).not.toHaveBeenCalled()
    expect(container.querySelector("span")).toHaveTextContent("Second")
    expect(container.querySelector("section")).toBeNull()

    await act(async () => {
      init1.resolve(true)
      await init1.promise
    })

    expect(wasmMocks.sanitizeRichText).not.toHaveBeenCalled()
    expect(container.querySelector("section")).toBeNull()
    expect(container.querySelector("em")).toBeNull()
    expect(container.querySelector("span")).toHaveTextContent("Second")
  })
})
