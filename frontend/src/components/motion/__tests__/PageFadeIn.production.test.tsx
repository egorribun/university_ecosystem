import { act, render, screen } from "@testing-library/react"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

let PageFadeIn: typeof import("@/components/motion/PageFadeIn").default

beforeAll(async () => {
  vi.stubEnv("MODE", "production")
  vi.resetModules()
  ;({ default: PageFadeIn } = await import("@/components/motion/PageFadeIn"))
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

afterAll(() => {
  vi.unstubAllEnvs()
})

describe("PageFadeIn — production scheduling", () => {
  it("waits for RAF and cancels a pending frame on unmount", () => {
    let frameCallback: FrameRequestCallback | undefined
    const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      frameCallback = callback
      return 17
    })
    const cancelAnimationFrame = vi.fn()
    vi.stubGlobal("requestAnimationFrame", requestAnimationFrame)
    vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrame)

    const { unmount } = render(<PageFadeIn>content</PageFadeIn>)
    const root = screen.getByText("content").closest("[data-page-fade]")!

    expect(root).toHaveAttribute("data-ready", "false")
    expect(requestAnimationFrame).toHaveBeenCalledOnce()

    act(() => frameCallback?.(0))
    expect(root).toHaveAttribute("data-ready", "true")

    unmount()
    expect(cancelAnimationFrame).toHaveBeenCalledWith(17)
  })

  it("falls back to a timeout when requestAnimationFrame is unavailable", () => {
    let timeoutCallback: (() => void) | undefined
    const setTimeout = vi.spyOn(window, "setTimeout").mockImplementation((handler) => {
      timeoutCallback = handler as unknown as () => void
      return 23 as unknown as ReturnType<typeof globalThis.setTimeout>
    })
    const clearTimeout = vi.spyOn(window, "clearTimeout")
    vi.stubGlobal("requestAnimationFrame", undefined)

    const { unmount } = render(<PageFadeIn>legacy</PageFadeIn>)
    const root = screen.getByText("legacy").closest("[data-page-fade]")!
    expect(root).toHaveAttribute("data-ready", "false")
    expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 16)

    act(() => timeoutCallback?.())
    expect(root).toHaveAttribute("data-ready", "true")

    unmount()
    expect(clearTimeout).toHaveBeenCalledWith(23)
  })

  it("schedules one frame across rerenders", () => {
    let frameCallback: FrameRequestCallback | undefined
    const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      frameCallback = callback
      return 31
    })
    vi.stubGlobal("requestAnimationFrame", requestAnimationFrame)
    vi.stubGlobal("cancelAnimationFrame", vi.fn())

    const { rerender } = render(<PageFadeIn>stable</PageFadeIn>)
    act(() => frameCallback?.(0))
    rerender(<PageFadeIn>stable again</PageFadeIn>)
    rerender(<PageFadeIn>stable once more</PageFadeIn>)

    expect(screen.getByText("stable once more").closest("[data-page-fade]")).toHaveAttribute(
      "data-ready",
      "true"
    )
    expect(requestAnimationFrame).toHaveBeenCalledOnce()
  })
})
