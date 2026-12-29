import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import type { ReactNode } from "react"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { useClock } from "@/hooks/useClock"

function ClockMarkup() {
  const { hh, mm, dateStr } = useClock("en-US")
  return <p>{`${hh}:${mm}|${dateStr}`}</p>
}

function mockLocalTimezone(initialTimezone: string) {
  let timeZone = initialTimezone
  const toLocaleDateString = Date.prototype.toLocaleDateString
  const localTimePart = (date: Date, part: "hour" | "minute") => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date)
    return Number(parts.find(({ type }) => type === part)?.value)
  }

  // Stryker uses Node worker threads, where process.env.TZ cannot change
  // Date's native timezone. Model local reads with IANA timezone data while
  // leaving the frozen instant, UTC methods and timer behavior intact.
  const spies = [
    vi.spyOn(Date.prototype, "getHours").mockImplementation(function (this: Date) {
      return localTimePart(this, "hour")
    }),
    vi.spyOn(Date.prototype, "getMinutes").mockImplementation(function (this: Date) {
      return localTimePart(this, "minute")
    }),
    vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
      this: Date,
      locales,
      options
    ) {
      return toLocaleDateString.call(this, locales, { timeZone, ...options })
    }),
  ]

  return {
    setTimezone(nextTimezone: string) {
      timeZone = nextTimezone
    },
    restore() {
      spies.forEach((spy) => spy.mockRestore())
    },
  }
}

describe("useClock", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-14T10:20:30.250"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("aligns the first tick to a minute and then updates every minute", () => {
    const { result, unmount } = renderHook(() => useClock("en-US"))
    expect(result.current.isReady).toBe(true)
    expect(result.current.hh).toBe("10")
    expect(result.current.mm).toBe("20")
    expect(result.current.time.getSeconds()).toBe(0)

    act(() => vi.advanceTimersByTime(29_750))
    expect(result.current.mm).toBe("21")

    act(() => vi.advanceTimersByTime(60_000))
    expect(result.current.mm).toBe("22")
    unmount()
  })

  it("cleans up safely before the minute-alignment timeout fires", () => {
    const { unmount } = renderHook(() => useClock("ru-RU"))
    expect(() => unmount()).not.toThrow()
  })

  it("recovers on the next minute when the alignment timer fires early", () => {
    vi.setSystemTime(new Date("2026-08-14T10:20:30.000"))
    const timeoutDescriptor = Object.getOwnPropertyDescriptor(window, "setTimeout")!
    const originalSetTimeout = window.setTimeout.bind(window)
    let firedEarly = false
    Object.defineProperty(window, "setTimeout", {
      ...timeoutDescriptor,
      value: (handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (!firedEarly && timeout === 30_000) {
          firedEarly = true
          return originalSetTimeout(handler, timeout - 10, ...args)
        }
        return originalSetTimeout(handler, timeout, ...args)
      },
    })
    let unmount: (() => void) | undefined

    try {
      const rendered = renderHook(() => useClock("en-US"))
      unmount = rendered.unmount
      expect(firedEarly).toBe(true)
      expect(rendered.result.current.hh).toBe("10")
      expect(rendered.result.current.mm).toBe("20")

      act(() => vi.advanceTimersByTime(29_990))
      expect(Date.now()).toBe(new Date("2026-08-14T10:20:59.990").getTime())
      expect(rendered.result.current.mm).toBe("20")

      act(() => vi.advanceTimersByTime(10))
      expect(Date.now()).toBe(new Date("2026-08-14T10:21:00.000").getTime())
      expect(rendered.result.current.mm).toBe("21")
    } finally {
      try {
        unmount?.()
      } finally {
        Object.defineProperty(window, "setTimeout", timeoutDescriptor)
      }
    }
  })

  it("resyncs to the next minute boundary after the clock jumps forward", () => {
    vi.setSystemTime(new Date("2026-08-14T10:20:30.000"))
    const { result, unmount } = renderHook(() => useClock("en-US"))

    try {
      expect(result.current.hh).toBe("10")
      expect(result.current.mm).toBe("20")

      // Jump wall clock so the pending 30s timer wakes at 10:25:45.000.
      vi.setSystemTime(new Date("2026-08-14T10:25:15.000"))
      act(() => vi.advanceTimersByTime(30_000))
      expect(Date.now()).toBe(new Date("2026-08-14T10:25:45.000").getTime())
      expect(result.current.mm).toBe("25")

      act(() => vi.advanceTimersByTime(15_000))
      expect(result.current.mm).toBe("26")
    } finally {
      unmount()
    }
  })

  it.each([
    ["2026-09-30T03:14:52.000Z", "06:14|Wednesday, September 30"],
    ["2026-09-30T22:14:52.000Z", "01:14|Thursday, October 1"],
  ])("hydrates across server and browser timezones at %s", async (instant, expectedClock) => {
    const timezone = mockLocalTimezone("UTC")
    const recoverableErrors: unknown[] = []
    const container = document.createElement("div")
    let unmount: (() => void) | undefined

    try {
      vi.setSystemTime(new Date(instant))
      const serverMarkup = renderToString(<ClockMarkup />)
      expect(serverMarkup).toBe("<p>--:--|</p>")
      container.innerHTML = serverMarkup

      timezone.setTimezone("Europe/Istanbul")
      const root = hydrateRoot(container, <ClockMarkup />, {
        onRecoverableError: (error) => recoverableErrors.push(error),
      })
      unmount = () => root.unmount()

      await act(async () => {})

      expect(recoverableErrors).toEqual([])
      expect(container.textContent).toBe(expectedClock)
      expect(Date.now()).toBe(Date.parse(instant))
    } finally {
      try {
        if (unmount) await act(async () => unmount?.())
      } finally {
        timezone.restore()
      }
    }
  })
})

describe("useClock campus zone", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ["UTC", "22", "37", "Tuesday, December 1"],
    ["Europe/Moscow", "01", "37", "Wednesday, December 2"],
  ])("shows the %s campus wall clock and date, not the browser's", (timeZone, hh, mm, date) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-01T22:37:20.000Z"))
    // The browser is UTC+2 (00:37 on Wednesday); its local fields must not leak.
    const browser = mockLocalTimezone("Europe/Helsinki")
    try {
      const { result } = renderHook(() => useClock("en-US"), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <CampusTimezoneProvider timeZone={timeZone}>{children}</CampusTimezoneProvider>
        ),
      })

      expect(result.current).toMatchObject({ hh, mm, dateStr: date, isReady: true })
      expect(result.current.time.toISOString()).toBe("2026-12-01T22:37:00.000Z")
    } finally {
      browser.restore()
    }
  })
})
