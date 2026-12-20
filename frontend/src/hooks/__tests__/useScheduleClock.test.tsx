import { act, renderHook } from "@testing-library/react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useScheduleClock } from "../useScheduleClock"

function mockVisibilityState(initial: DocumentVisibilityState) {
  const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
  let state = initial
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  })
  return {
    set(value: DocumentVisibilityState) {
      state = value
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

  it("does not create an interval or visibility listener while disabled", () => {
    const timersBefore = vi.getTimerCount()
    const addListener = vi.spyOn(document, "addEventListener")
    const rendered = renderHook(() => useScheduleClock(false))
    try {
      expect(vi.getTimerCount()).toBe(timersBefore)
      expect(addListener.mock.calls.some(([type]) => type === "visibilitychange")).toBe(false)
    } finally {
      rendered.unmount()
    }
    expect(vi.getTimerCount()).toBe(timersBefore)
  })

  it("refreshes immediately when enabled after time advances", () => {
    const before = new Date("2026-07-15T09:30:00.000Z")
    const after = new Date("2026-07-15T09:31:00.000Z")
    const timersBefore = vi.getTimerCount()
    const visibility = mockVisibilityState("visible")
    const useClock = ({ enabled }: { enabled: boolean }) => useScheduleClock(enabled)
    const rendered = renderHook(useClock, { initialProps: { enabled: false } })
    try {
      expect(rendered.result.current.getTime()).toBe(before.getTime())
      vi.setSystemTime(after)
      rendered.rerender({ enabled: true })
      expect(rendered.result.current.getTime()).toBe(after.getTime())
      expect(vi.getTimerCount()).toBe(timersBefore + 1)
    } finally {
      rendered.unmount()
      visibility.restore()
    }
    expect(vi.getTimerCount()).toBe(timersBefore)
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

  it("clears its interval and visibility listener on unmount", () => {
    const timersBefore = vi.getTimerCount()
    const visibility = mockVisibilityState("visible")
    const removeListener = vi.spyOn(document, "removeEventListener")
    const rendered = renderHook(() => useScheduleClock())
    try {
      expect(vi.getTimerCount()).toBe(timersBefore + 1)
    } finally {
      rendered.unmount()
      visibility.restore()
    }
    expect(vi.getTimerCount()).toBe(timersBefore)
    expect(removeListener.mock.calls.some(([type]) => type === "visibilitychange")).toBe(true)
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
      expect(vi.getTimerCount()).toBe(0)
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
