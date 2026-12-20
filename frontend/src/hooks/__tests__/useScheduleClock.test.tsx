import { act, renderHook } from "@testing-library/react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useScheduleClock } from "../useScheduleClock"

function mockVisibilityState(initial: DocumentVisibilityState) {
  const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
  let state = initial
  let reads = 0
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => {
      reads += 1
      return state
    },
  })
  return {
    set(value: DocumentVisibilityState) {
      state = value
    },
    /** How many times the page state was consulted; an inactive clock never consults it. */
    get reads() {
      return reads
    },
    restore() {
      if (original) {
        Object.defineProperty(document, "visibilityState", original)
      } else {
        Reflect.deleteProperty(document, "visibilityState")
      }
    },
  }
}

describe("useScheduleClock", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-07-15T09:30:00.000Z"))
  })

  afterEach(() => {
    globalThis.__ssrNowGetter__ = undefined
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("neither ticks nor follows visibility changes while disabled", () => {
    const visibility = mockVisibilityState("visible")
    const rendered = renderHook(() => useScheduleClock(false))
    try {
      const mounted = rendered.result.current
      expect(mounted.getTime()).toBe(Date.parse("2026-07-15T09:30:00.000Z"))

      act(() => vi.advanceTimersByTime(120_000))
      expect(rendered.result.current).toBe(mounted)

      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(rendered.result.current).toBe(mounted)
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("refreshes immediately when enabled after time advances, then keeps ticking", () => {
    const before = new Date("2026-07-15T09:30:00.000Z")
    const after = new Date("2026-07-15T09:31:00.000Z")
    const visibility = mockVisibilityState("visible")
    const useClock = ({ enabled }: { enabled: boolean }) => useScheduleClock(enabled)
    const rendered = renderHook(useClock, { initialProps: { enabled: false } })
    try {
      expect(rendered.result.current.getTime()).toBe(before.getTime())
      vi.setSystemTime(after)
      rendered.rerender({ enabled: true })
      expect(rendered.result.current.getTime()).toBe(after.getTime())

      act(() => vi.advanceTimersByTime(60_000))
      expect(rendered.result.current.getTime()).toBe(after.getTime() + 60_000)
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("stops ticking and following visibility changes once it is disabled again", () => {
    const start = new Date("2026-07-15T09:30:00.000Z")
    const visibility = mockVisibilityState("visible")
    const useClock = ({ enabled }: { enabled: boolean }) => useScheduleClock(enabled)
    const rendered = renderHook(useClock, { initialProps: { enabled: true } })
    try {
      act(() => vi.advanceTimersByTime(60_000))
      expect(rendered.result.current.getTime()).toBe(start.getTime() + 60_000)

      rendered.rerender({ enabled: false })
      const stopped = rendered.result.current
      act(() => vi.advanceTimersByTime(120_000))
      expect(rendered.result.current).toBe(stopped)

      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(rendered.result.current).toBe(stopped)
      expect(stopped.getTime()).toBe(start.getTime() + 60_000)
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("updates when an enabled ticker crosses an epoch minute", () => {
    const initial = new Date("2026-07-15T09:29:45.000Z")
    vi.setSystemTime(initial)
    const visibility = mockVisibilityState("visible")
    const rendered = renderHook(() => useScheduleClock())
    try {
      expect(rendered.result.current.getTime()).toBe(initial.getTime())
      act(() => vi.advanceTimersByTime(30_000))
      expect(rendered.result.current.getTime()).toBe(initial.getTime() + 30_000)
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("keeps the same Date within the same epoch minute", () => {
    const initial = new Date("2026-07-15T09:30:05.000Z")
    vi.setSystemTime(initial)
    const visibility = mockVisibilityState("visible")
    const rendered = renderHook(() => useScheduleClock())
    const initialTick = rendered.result.current
    try {
      act(() => vi.advanceTimersByTime(30_000))
      expect(rendered.result.current).toBe(initialTick)
      expect(rendered.result.current.getTime()).toBe(initial.getTime())
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("pauses hidden ticks and refreshes immediately when visible", () => {
    const initial = new Date("2026-07-15T09:29:45.000Z")
    vi.setSystemTime(initial)
    const visibility = mockVisibilityState("hidden")
    const rendered = renderHook(() => useScheduleClock())
    const initialTick = rendered.result.current
    try {
      act(() => {
        vi.advanceTimersByTime(30_000)
        document.dispatchEvent(new Event("visibilitychange"))
      })
      expect(rendered.result.current).toBe(initialTick)
      visibility.set("visible")
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(rendered.result.current.getTime()).toBe(initial.getTime() + 30_000)
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("refreshes after a hidden day at the same wall-clock minute", () => {
    const before = new Date(2026, 6, 15, 9, 30)
    const after = new Date(2026, 6, 16, 9, 30)
    vi.setSystemTime(before)
    const visibility = mockVisibilityState("hidden")
    const rendered = renderHook(() => useScheduleClock())
    try {
      expect(rendered.result.current.getTime()).toBe(before.getTime())
      vi.setSystemTime(after)
      visibility.set("visible")
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(rendered.result.current.getTime()).toBe(after.getTime())
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("adds no work to timers or visibility changes once unmounted", () => {
    const visibility = mockVisibilityState("visible")
    const readsDuring = (action: () => void) => {
      const before = visibility.reads
      act(action)
      return visibility.reads - before
    }
    const advanceTwoMinutes = () => vi.advanceTimersByTime(120_000)
    const changeVisibility = () => document.dispatchEvent(new Event("visibilitychange"))
    try {
      const readsByOtherListeners = readsDuring(changeVisibility)
      const rendered = renderHook(() => useScheduleClock())
      expect(readsDuring(advanceTwoMinutes)).toBeGreaterThan(0)
      expect(readsDuring(changeVisibility)).toBeGreaterThan(readsByOtherListeners)

      rendered.unmount()
      expect(readsDuring(advanceTwoMinutes)).toBe(0)
      expect(readsDuring(changeVisibility)).toBe(readsByOtherListeners)
    } finally {
      visibility.restore()
    }
  })

  it("renders the request instant during SSR, or the real time without one", () => {
    function Probe() {
      return <span>{useScheduleClock().getTime()}</span>
    }
    const requestTime = Date.parse("2026-07-15T09:29:58.000Z")

    globalThis.__ssrNowGetter__ = () => requestTime
    expect(renderToString(<Probe />)).toBe(`<span>${requestTime}</span>`)

    globalThis.__ssrNowGetter__ = () => undefined
    expect(renderToString(<Probe />)).toBe(`<span>${Date.parse("2026-07-15T09:30:00.000Z")}</span>`)
  })

  it("hydrates at the request instant, then catches up even while disabled", async () => {
    const requestTime = Date.parse("2026-07-15T09:29:58.000Z")
    const clientTime = Date.parse("2026-07-15T09:31:10.000Z")
    const rendered: number[] = []
    function Probe() {
      const now = useScheduleClock(false).getTime()
      rendered.push(now)
      return <span>{now}</span>
    }
    const visibility = mockVisibilityState("visible")
    const container = document.createElement("div")
    document.body.append(container)
    const onRecoverableError = vi.fn()

    globalThis.__ssrNowGetter__ = () => requestTime
    container.innerHTML = renderToString(<Probe />)
    rendered.length = 0
    vi.setSystemTime(clientTime)
    let root: ReturnType<typeof hydrateRoot> | undefined
    try {
      await act(async () => {
        root = hydrateRoot(container, <Probe />, { onRecoverableError })
      })
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(rendered[0]).toBe(requestTime)
      expect(container.textContent).toBe(String(clientTime))

      act(() => vi.advanceTimersByTime(120_000))
      expect(container.textContent).toBe(String(clientTime))
    } finally {
      act(() => root?.unmount())
      container.remove()
      visibility.restore()
    }
  })

  it("mounts after hydration at the real time, not the stale request instant", () => {
    globalThis.__ssrNowGetter__ = () => Date.parse("2026-07-15T08:00:00.000Z")
    const rendered = renderHook(() => useScheduleClock(false))
    try {
      expect(rendered.result.current.getTime()).toBe(Date.parse("2026-07-15T09:30:00.000Z"))
    } finally {
      rendered.unmount()
    }
  })

  it("catches up once on mount while disabled", () => {
    const before = new Date("2026-07-15T09:30:00.000Z")
    const after = new Date("2026-07-15T09:32:00.000Z")
    const visibility = mockVisibilityState("visible")
    let captured: Date | undefined
    const rendered = renderHook(() => {
      const now = useScheduleClock(false)
      if (captured === undefined) {
        captured = now
        vi.setSystemTime(after)
      }
      return now
    })
    try {
      expect(captured?.getTime()).toBe(before.getTime())
      expect(rendered.result.current.getTime()).toBe(after.getTime())
      act(() => vi.advanceTimersByTime(120_000))
      expect(rendered.result.current.getTime()).toBe(after.getTime())
    } finally {
      rendered.unmount()
      visibility.restore()
    }
  })

  it("uses browser time on client mount even when hidden or within the same minute as the SSR instant", () => {
    const staleSsrTime = Date.parse("2026-07-15T08:00:00.000Z")
    const clientTime = Date.parse("2026-07-15T09:30:40.000Z")
    globalThis.__ssrNowGetter__ = () => staleSsrTime
    vi.setSystemTime(clientTime)
    const visibility = mockVisibilityState("hidden")
    const hiddenMount = renderHook(() => useScheduleClock(false))
    try {
      expect(hiddenMount.result.current.getTime()).toBe(clientTime)
    } finally {
      hiddenMount.unmount()
    }

    const sameMinuteSsrTime = Date.parse("2026-07-15T09:30:05.000Z")
    globalThis.__ssrNowGetter__ = () => sameMinuteSsrTime
    visibility.set("visible")
    const visibleMount = renderHook(() => useScheduleClock(false))
    try {
      expect(visibleMount.result.current.getTime()).toBe(clientTime)
    } finally {
      visibleMount.unmount()
      visibility.restore()
    }
  })

  it("ignores visibilitychange events while the document is in a non-visible prerender state", () => {
    const initial = new Date("2026-07-15T09:30:00.000Z")
    const after = new Date("2026-07-15T09:31:00.000Z")
    vi.setSystemTime(initial)
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let rawState: string = "hidden"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => rawState,
    })
    const rendered = renderHook(() => useScheduleClock())
    try {
      expect(rendered.result.current.getTime()).toBe(initial.getTime())
      vi.setSystemTime(after)
      rawState = "prerender"
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(rendered.result.current.getTime()).toBe(initial.getTime())

      rawState = "visible"
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(rendered.result.current.getTime()).toBe(after.getTime())
    } finally {
      rendered.unmount()
      if (original) {
        Object.defineProperty(document, "visibilityState", original)
      } else {
        Reflect.deleteProperty(document, "visibilityState")
      }
    }
  })
})
