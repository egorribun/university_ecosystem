import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/utils/deviceCapabilities", () => ({
  isLowPowerDevice: () => false,
}))

import { WeatherParticles } from "@/components/map/WeatherParticles"

class TestResizeObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function createCanvasContextStub() {
  const clearRect = vi.fn()
  const stroke = vi.fn()
  const context: CanvasRenderingContext2D = Object.assign(Object.create(null), {
    clearRect,
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
  })
  return { context, clearRect, stroke }
}

function installFrameScheduler() {
  const pendingFrames = new Map<number, FrameRequestCallback>()
  let nextId = 0

  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextId += 1
    pendingFrames.set(nextId, callback)
    return nextId
  })
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    pendingFrames.delete(id)
  })

  const tick = (now: number) => {
    const batch = Array.from(pendingFrames.values())
    pendingFrames.clear()
    act(() => {
      for (const callback of batch) {
        callback(now)
      }
    })
  }

  return { tick }
}

describe("WeatherParticles visibility lifecycle", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", TestResizeObserver)
    vi.spyOn(performance, "now").mockReturnValue(0)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("starts paused without drawing when mounted while the document is already hidden", () => {
    const { context, clearRect, stroke } = createCanvasContextStub()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context)
    const scheduler = installFrameScheduler()
    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true)

    render(<WeatherParticles condition="rain" isDark={false} />)

    scheduler.tick(16)
    scheduler.tick(32)

    expect(clearRect).not.toHaveBeenCalled()
    expect(stroke).not.toHaveBeenCalled()

    hiddenSpy.mockReturnValue(false)
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    scheduler.tick(48)
    expect(clearRect).toHaveBeenCalledTimes(1)
  })

  it("draws only once per tick after repeated visible visibilitychange events", () => {
    const { context, clearRect } = createCanvasContextStub()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context)
    const scheduler = installFrameScheduler()
    vi.spyOn(document, "hidden", "get").mockReturnValue(false)

    render(<WeatherParticles condition="rain" isDark={false} />)

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
      document.dispatchEvent(new Event("visibilitychange"))
    })

    scheduler.tick(16)

    expect(clearRect).toHaveBeenCalledTimes(1)
  })
})
