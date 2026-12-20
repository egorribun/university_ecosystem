import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mediaState = vi.hoisted(() => ({ reduced: false }))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => mediaState.reduced,
}))

import { easeOutExpo, useAnimatedFloat } from "../useAnimatedFloat"

describe("useAnimatedFloat", () => {
  beforeEach(() => {
    mediaState.reduced = false
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("uses the reduced-motion value immediately and follows target updates", () => {
    mediaState.reduced = true
    const { result, rerender } = renderHook(({ target }) => useAnimatedFloat(target, 0.2), {
      initialProps: { target: 12 },
    })

    expect(result.current).toBe(12)
    rerender({ target: 7 })
    expect(result.current).toBe(7)
  })

  it("animates toward a target with requestAnimationFrame", () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", vi.fn())

    const { result, unmount } = renderHook(() => useAnimatedFloat(10, 1))
    act(() => frames.shift()?.(0))
    act(() => frames.shift()?.(500))
    act(() => frames.shift()?.(1500))

    expect(result.current).toBe(10)
    unmount()
  })

  it("clamps the easing function at its endpoint", () => {
    expect(easeOutExpo(0)).toBe(0)
    expect(easeOutExpo(0.5)).toBeGreaterThan(0)
    expect(easeOutExpo(1)).toBe(1)
    expect(easeOutExpo(2)).toBe(1)
  })

  it("jumps directly to target without NaN when durationSeconds is non-positive or non-finite", () => {
    const { result: zeroResult } = renderHook(() => useAnimatedFloat(42, 0))
    expect(zeroResult.current).toBe(42)

    const { result: nanResult } = renderHook(() => useAnimatedFloat(15, Number.NaN))
    expect(nanResult.current).toBe(15)
  })

  it("interpolates intermediate frames from a non-zero timestamp and reaches the target value", () => {
    // Verify frame interpolation from non-zero rAF timestamps.
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", vi.fn())

    const { result } = renderHook(() => useAnimatedFloat(10, 1))
    expect(result.current).toBe(0)

    act(() => frames.shift()?.(1000))
    expect(result.current).toBe(0)

    act(() => frames.shift()?.(1100))
    expect(result.current).toBe(5)

    act(() => frames.shift()?.(2000))
    expect(result.current).toBe(10)
  })

  it("animates from the previous settled value when the target updates", () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", vi.fn())

    const { result, rerender } = renderHook(({ target }) => useAnimatedFloat(target, 1), {
      initialProps: { target: 10 },
    })

    act(() => frames.shift()?.(1000))
    act(() => frames.shift()?.(2000))
    expect(result.current).toBe(10)

    rerender({ target: 20 })
    act(() => frames.shift()?.(3000))
    expect(result.current).toBe(10)

    act(() => frames.shift()?.(3100))
    expect(result.current).toBe(15)

    act(() => frames.shift()?.(4000))
    expect(result.current).toBe(20)
  })

  it("honors the prefers-reduced-motion media query directly", async () => {
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn(() => 1)
    )
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }))

    vi.doUnmock("@/hooks/useMediaQuery")
    vi.resetModules()
    try {
      const { useAnimatedFloat: unmockedUseAnimatedFloat } = await import("../useAnimatedFloat")
      const { result } = renderHook(() => unmockedUseAnimatedFloat(24, 1))
      expect(result.current).toBe(24)
    } finally {
      vi.doMock("@/hooks/useMediaQuery", () => ({
        default: () => mediaState.reduced,
      }))
      vi.resetModules()
    }
  })

  it("cancels an in-flight animation when superseded by a newer target update", () => {
    let nextFrameId = 1
    const pendingFrames = new Map<number, FrameRequestCallback>()
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const frameId = nextFrameId
      nextFrameId += 1
      pendingFrames.set(frameId, callback)
      return frameId
    })
    vi.stubGlobal("cancelAnimationFrame", (frameId: number) => {
      pendingFrames.delete(frameId)
    })

    const flushFrame = (timestamp: number) => {
      const callbacks = [...pendingFrames.values()]
      pendingFrames.clear()
      for (const callback of callbacks) {
        callback(timestamp)
      }
    }

    const { result, rerender } = renderHook(
      ({ target, duration }) => useAnimatedFloat(target, duration),
      { initialProps: { target: 100, duration: 1 } }
    )

    act(() => flushFrame(1000))
    act(() => flushFrame(1100))
    expect(result.current).toBe(50)

    rerender({ target: 20, duration: 0.2 })
    act(() => flushFrame(1200))
    expect(result.current).toBe(50)

    act(() => flushFrame(1400))
    expect(result.current).toBe(20)

    act(() => flushFrame(2000))
    expect(result.current).toBe(20)
  })
})
