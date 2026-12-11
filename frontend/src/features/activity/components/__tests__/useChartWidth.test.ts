import { describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"

import { useChartWidth } from "@/features/activity/components/useChartWidth"

describe("useChartWidth", () => {
  it("observes an attached element until its cleanup and ignores a ref call without one", () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe
        unobserve() {}
        disconnect = disconnect
      }
    )

    const { result } = renderHook(() => useChartWidth(560))
    const [ref] = result.current

    // A ref callback may be handed null (detach without a cleanup, or a
    // composed ref): nothing is observed and the initial width stays.
    expect(ref(null)).toBeUndefined()
    expect(observe).not.toHaveBeenCalled()
    expect(result.current[1]).toBe(560)

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    const cleanup = ref(svg)
    expect(observe).toHaveBeenCalledWith(svg)
    cleanup?.()
    expect(disconnect).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})
