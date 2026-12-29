import { renderHook, act } from "@testing-library/react"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { useScheduleURLSync } from "../useScheduleURLSync"
import { useURLState } from "@/hooks/useURLState"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"

// Mock hooks
vi.mock("@/hooks/useURLState")
vi.mock("@/stores/scheduleUIStore")

describe("useScheduleURLSync", () => {
  const mockSetParam = vi.fn()
  const mockSetWeekOffset = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()

    // Default mocks
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })

    vi.mocked(useScheduleUIStore).mockImplementation((selector) => {
      const state = {
        weekOffset: 0,
        setWeekOffset: mockSetWeekOffset,
      } as any
      return selector(state)
    })
  })

  it("syncs URL to store on mount", () => {
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "2" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })

    renderHook(() => useScheduleURLSync())

    expect(mockSetWeekOffset).toHaveBeenCalledWith(2)
  })

  it("normalizes an invalid URL week to the current week", () => {
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "not-a-number" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
    vi.mocked(useScheduleUIStore).mockImplementation((selector) =>
      selector({ weekOffset: 3, setWeekOffset: mockSetWeekOffset } as never)
    )

    renderHook(() => useScheduleURLSync())

    expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
  })

  it("does NOT write to URL on mount (URL is authoritative at mount time)", () => {
    // Store→URL effect skips its first run so that a stale
    // weekOffset=0 does not clear a valid ?w=N URL param before the
    // URL→store effect has a chance to push the parsed value into the store.
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "1" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })

    vi.mocked(useScheduleUIStore).mockImplementation((selector) => {
      const state = {
        weekOffset: 0, // stale store value at mount
        setWeekOffset: mockSetWeekOffset,
      } as any
      return selector(state)
    })

    renderHook(() => useScheduleURLSync())

    // setParam MUST NOT be called on mount — that would strip ?w=1 from the
    // URL, triggering a spurious navigation and a 90s E2E teardown hang.
    expect(mockSetParam).not.toHaveBeenCalled()
    // But the URL→store direction must still fire.
    expect(mockSetWeekOffset).toHaveBeenCalledWith(1)
  })

  it("syncs store to URL when weekOffset changes after mount", () => {
    let currentWeekOffset = 0

    vi.mocked(useScheduleUIStore).mockImplementation((selector) => {
      const state = {
        weekOffset: currentWeekOffset,
        setWeekOffset: mockSetWeekOffset,
      } as any
      return selector(state)
    })

    const { rerender } = renderHook(() => useScheduleURLSync())

    // First render (mount) — store→URL is skipped, setParam NOT called.
    expect(mockSetParam).not.toHaveBeenCalled()

    // Simulate weekOffset changing to 3 after mount (e.g. user clicks "next week").
    currentWeekOffset = 3
    act(() => {
      rerender()
    })

    // SetParam now takes `number` for `w` after schedule schema
    // changed to `v.union([v.number(), v.pipe(v.string(), v.transform(...))])`
    expect(mockSetParam).toHaveBeenCalledWith("w", 3)
  })

  it("lets a simultaneous URL and store change follow the URL", () => {
    let currentWeekOffset = 1

    vi.mocked(useURLState).mockReturnValue({
      params: { w: "1" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })

    vi.mocked(useScheduleUIStore).mockImplementation((selector) =>
      selector({
        weekOffset: currentWeekOffset,
        setWeekOffset: mockSetWeekOffset,
      } as never)
    )

    const { rerender } = renderHook(() => useScheduleURLSync())
    expect(mockSetParam).not.toHaveBeenCalled()

    currentWeekOffset = 4
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "2" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })

    act(() => {
      rerender()
    })

    expect(mockSetWeekOffset).toHaveBeenCalledWith(2)
    expect(mockSetParam).not.toHaveBeenCalled()
  })

  it("removes 'w' param when weekOffset resets to 0 after mount", () => {
    let currentWeekOffset = 1

    vi.mocked(useURLState).mockReturnValue({
      params: { w: "1" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })

    vi.mocked(useScheduleUIStore).mockImplementation((selector) => {
      const state = {
        weekOffset: currentWeekOffset,
        setWeekOffset: mockSetWeekOffset,
      } as any
      return selector(state)
    })

    const { rerender } = renderHook(() => useScheduleURLSync())

    // On mount: weekOffset=1, urlWeek="1" → no write needed.
    expect(mockSetParam).not.toHaveBeenCalled()

    // User navigates back to current week → weekOffset resets to 0.
    currentWeekOffset = 0
    act(() => {
      rerender()
    })

    expect(mockSetParam).toHaveBeenCalledWith("w", "")
  })

  it("resets the store when a malformed URL week arrives after mount", () => {
    let currentWeekOffset = 1
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "1" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
    vi.mocked(useScheduleUIStore).mockImplementation((selector) =>
      selector({ weekOffset: currentWeekOffset, setWeekOffset: mockSetWeekOffset } as never)
    )

    const { rerender } = renderHook(() => useScheduleURLSync())
    expect(mockSetWeekOffset).not.toHaveBeenCalled()

    currentWeekOffset = 1
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "not-a-number" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
    act(() => rerender())

    expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
  })

  it("treats an omitted w parameter as current week without writing back when the store catches up", () => {
    type StoreState = Parameters<Parameters<typeof useScheduleUIStore>[0]>[0]
    const buildState = (offset: number): StoreState => ({
      weekOffset: offset,
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
      setWeekOffset: mockSetWeekOffset,
      nextWeek: vi.fn(),
      previousWeek: vi.fn(),
      goToCurrentWeek: vi.fn(),
      toggleWeekday: vi.fn(),
      togglePastLessons: vi.fn(),
      toggleCompactMode: vi.fn(),
      resetPreferences: vi.fn(),
    })

    let currentWeekOffset = 1
    vi.mocked(useURLState).mockReturnValue({
      params: {},
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
    vi.mocked(useScheduleUIStore).mockImplementation((selector) =>
      selector(buildState(currentWeekOffset))
    )

    const { rerender } = renderHook(() => useScheduleURLSync())
    expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
    expect(mockSetParam).not.toHaveBeenCalled()

    currentWeekOffset = 0
    act(() => {
      rerender()
    })

    expect(mockSetParam).not.toHaveBeenCalled()
  })

  it("does not write to the store when a URL change parses to the existing weekOffset", () => {
    type StoreState = Parameters<Parameters<typeof useScheduleUIStore>[0]>[0]
    const buildState = (offset: number): StoreState => ({
      weekOffset: offset,
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
      setWeekOffset: mockSetWeekOffset,
      nextWeek: vi.fn(),
      previousWeek: vi.fn(),
      goToCurrentWeek: vi.fn(),
      toggleWeekday: vi.fn(),
      togglePastLessons: vi.fn(),
      toggleCompactMode: vi.fn(),
      resetPreferences: vi.fn(),
    })

    vi.mocked(useURLState).mockReturnValue({
      params: {},
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
    vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(0)))

    const { rerender } = renderHook(() => useScheduleURLSync())
    expect(mockSetWeekOffset).not.toHaveBeenCalled()

    vi.mocked(useURLState).mockReturnValue({
      params: { w: "0" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
    act(() => {
      rerender()
    })

    expect(mockSetWeekOffset).not.toHaveBeenCalled()
  })

  it("does not rewrite the URL when weekOffset catches up to the already-matching URL week", () => {
    type StoreState = Parameters<Parameters<typeof useScheduleUIStore>[0]>[0]
    const buildState = (offset: number): StoreState => ({
      weekOffset: offset,
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
      setWeekOffset: mockSetWeekOffset,
      nextWeek: vi.fn(),
      previousWeek: vi.fn(),
      goToCurrentWeek: vi.fn(),
      toggleWeekday: vi.fn(),
      togglePastLessons: vi.fn(),
      toggleCompactMode: vi.fn(),
      resetPreferences: vi.fn(),
    })

    let currentWeekOffset = 0
    vi.mocked(useURLState).mockReturnValue({
      params: { w: "2" },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
    vi.mocked(useScheduleUIStore).mockImplementation((selector) =>
      selector(buildState(currentWeekOffset))
    )

    const { rerender } = renderHook(() => useScheduleURLSync())
    expect(mockSetWeekOffset).toHaveBeenCalledWith(2)
    expect(mockSetParam).not.toHaveBeenCalled()

    currentWeekOffset = 2
    act(() => {
      rerender()
    })

    expect(mockSetParam).not.toHaveBeenCalled()
  })

  type StoreState = Parameters<Parameters<typeof useScheduleUIStore>[0]>[0]
  const buildState = (offset: number): StoreState => ({
    weekOffset: offset,
    hiddenWeekdays: [],
    showPastLessons: true,
    compactMode: false,
    setWeekOffset: mockSetWeekOffset,
    nextWeek: vi.fn(),
    previousWeek: vi.fn(),
    goToCurrentWeek: vi.fn(),
    toggleWeekday: vi.fn(),
    togglePastLessons: vi.fn(),
    toggleCompactMode: vi.fn(),
    resetPreferences: vi.fn(),
  })

  const mockUrlWeek = (w: string) => {
    vi.mocked(useURLState).mockReturnValue({
      params: { w },
      setParam: mockSetParam,
      setParams: vi.fn(),
    })
  }

  const outOfRangeWeeks = ["99999999999", "-99999999999", "20000000", "-20000000", "1e+21", "1.5"]

  it.each(outOfRangeWeeks)(
    "treats out-of-range URL week %s as week 0 on mount when store is non-zero",
    (raw) => {
      mockUrlWeek(raw)
      vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(2)))

      renderHook(() => useScheduleURLSync())

      expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
    }
  )

  it.each(outOfRangeWeeks)(
    "does not update the store for out-of-range URL week %s when already at week 0",
    (raw) => {
      mockUrlWeek(raw)
      vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(0)))

      renderHook(() => useScheduleURLSync())

      expect(mockSetWeekOffset).not.toHaveBeenCalled()
    }
  )

  it.each(["99999999999", "-99999999999"])(
    "resets the store to week 0 when URL changes to out-of-range week %s after mount",
    (nextWeek) => {
      mockUrlWeek("1")
      vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(1)))

      const { rerender } = renderHook(() => useScheduleURLSync())
      expect(mockSetWeekOffset).not.toHaveBeenCalled()

      mockUrlWeek(nextWeek)
      act(() => {
        rerender()
      })

      expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
    }
  )

  it("normalizes negative zero in the URL to positive zero", () => {
    mockUrlWeek("-0")
    vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(2)))

    renderHook(() => useScheduleURLSync())

    expect(mockSetWeekOffset).toHaveBeenCalledTimes(1)
    expect(mockSetWeekOffset.mock.calls[0]?.[0]).toBe(0)
    expect(Object.is(mockSetWeekOffset.mock.calls[0]?.[0], 0)).toBe(true)
  })

  it.each([
    ["-52", -52],
    ["-2", -2],
    ["0", 0],
    ["2", 2],
    ["100", 100],
  ])("syncs valid offset %s from the URL on mount", (raw, expected) => {
    mockUrlWeek(raw)
    vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(5)))

    renderHook(() => useScheduleURLSync())

    expect(mockSetWeekOffset).toHaveBeenCalledWith(expected)
  })

  it("validates URL week offsets against the campus timezone date", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      // Sunday 2026-06-21 in UTC and local time; Monday 2026-06-22 in Pacific/Kiritimati (UTC+14).
      vi.setSystemTime(new Date("2026-06-21T12:00:00.000Z"))
      mockUrlWeek("14282767")
      vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(2)))

      renderHook(() => useScheduleURLSync(), {
        wrapper: ({ children }) => (
          <CampusTimezoneProvider timeZone="Pacific/Kiritimati">{children}</CampusTimezoneProvider>
        ),
      })

      expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("revalidates the URL week offset when the campus timezone changes", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      // Sunday 2026-06-21 in UTC and local time; Monday 2026-06-22 in Pacific/Kiritimati (UTC+14).
      vi.setSystemTime(new Date("2026-06-21T12:00:00.000Z"))
      let currentTimeZone: string | null = null
      let currentWeekOffset = 0
      mockUrlWeek("14282767")
      vi.mocked(useScheduleUIStore).mockImplementation((selector) =>
        selector(buildState(currentWeekOffset))
      )

      const { rerender } = renderHook(() => useScheduleURLSync(), {
        wrapper: ({ children }) => (
          <CampusTimezoneProvider timeZone={currentTimeZone}>{children}</CampusTimezoneProvider>
        ),
      })

      expect(mockSetWeekOffset).toHaveBeenCalledWith(14282767)

      currentWeekOffset = 14282767
      currentTimeZone = "Pacific/Kiritimati"
      mockSetWeekOffset.mockClear()
      act(() => {
        rerender()
      })

      expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps a valid URL week offset unchanged when the campus timezone loads", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2026-06-21T12:00:00.000Z"))
      let currentTimeZone: string | null = null
      mockUrlWeek("2")
      vi.mocked(useScheduleUIStore).mockImplementation((selector) => selector(buildState(2)))

      const { rerender } = renderHook(() => useScheduleURLSync(), {
        wrapper: ({ children }) => (
          <CampusTimezoneProvider timeZone={currentTimeZone}>{children}</CampusTimezoneProvider>
        ),
      })

      expect(mockSetWeekOffset).not.toHaveBeenCalled()

      currentTimeZone = "Pacific/Kiritimati"
      act(() => {
        rerender()
      })

      expect(mockSetWeekOffset).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("resets an offset that becomes invalid when weekOffset and campus timezone change together", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      // Sunday 2026-06-21 in UTC and local time; Monday 2026-06-22 in Pacific/Kiritimati (UTC+14).
      vi.setSystemTime(new Date("2026-06-21T12:00:00.000Z"))
      let currentTimeZone: string | null = null
      let currentWeekOffset = 0
      mockUrlWeek("")
      vi.mocked(useScheduleUIStore).mockImplementation((selector) =>
        selector(buildState(currentWeekOffset))
      )

      const { rerender } = renderHook(() => useScheduleURLSync(), {
        wrapper: ({ children }) => (
          <CampusTimezoneProvider timeZone={currentTimeZone}>{children}</CampusTimezoneProvider>
        ),
      })

      expect(mockSetParam).not.toHaveBeenCalled()
      expect(mockSetWeekOffset).not.toHaveBeenCalled()

      currentWeekOffset = 14282767
      currentTimeZone = "Pacific/Kiritimati"
      act(() => {
        rerender()
      })

      expect(mockSetParam).not.toHaveBeenCalled()
      expect(mockSetWeekOffset).toHaveBeenCalledWith(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
