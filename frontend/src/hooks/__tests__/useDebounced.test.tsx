import { renderHook, act, cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useDebounced } from "../useDebounced"

describe("useDebounced", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(async () => {
    const errors: unknown[] = []
    const steps = [
      cleanup,
      () =>
        act(async () => {
          await vi.runOnlyPendingTimersAsync()
        }),
      () => vi.useRealTimers(),
    ]
    for (const step of steps) {
      try {
        await step()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, "useDebounced fixture cleanup failed")
  })

  // ---------------------------------------------------------------------------
  // Initial value
  // ---------------------------------------------------------------------------
  it("returns the initial value immediately", () => {
    const { result } = renderHook(() => useDebounced("hello", "search"))
    expect(result.current).toBe("hello")
  })

  // ---------------------------------------------------------------------------
  // Debounce delay — value is not updated before the timer fires
  // ---------------------------------------------------------------------------
  it("does not update value before the delay has passed", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "search"), {
      initialProps: { value: "initial" },
    })

    rerender({ value: "updated" })
    // Half-way — should not have updated yet
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(result.current).toBe("initial")
  })

  it("updates value after the delay has passed", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "search"), {
      initialProps: { value: "initial" },
    })

    rerender({ value: "updated" })
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(result.current).toBe("updated")
  })

  // ---------------------------------------------------------------------------
  // Debounce cancellation — rapid changes should only apply the last one
  // ---------------------------------------------------------------------------
  it("only applies the last value when the input changes rapidly", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "search"), {
      initialProps: { value: "a" },
    })

    rerender({ value: "b" })
    act(() => vi.advanceTimersByTime(100))
    rerender({ value: "c" })
    act(() => vi.advanceTimersByTime(100))
    rerender({ value: "d" })
    // Timer resets each rerender — only fires after 200ms from the last update
    act(() => vi.advanceTimersByTime(200))
    expect(result.current).toBe("d")
  })

  it("restarts the deadline and never publishes a superseded value", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "validation"), {
      initialProps: { value: "initial" },
    })
    rerender({ value: "superseded" })
    act(() => vi.advanceTimersByTime(200))
    rerender({ value: "latest" })
    expect(vi.getTimerCount()).toBe(1)

    // The first update would have fired here if its timeout were not cancelled.
    act(() => vi.advanceTimersByTime(150))
    expect(result.current).toBe("initial")
    act(() => vi.advanceTimersByTime(199))
    expect(result.current).toBe("initial")
    act(() => vi.advanceTimersByTime(1))
    expect(result.current).toBe("latest")
    expect(vi.getTimerCount()).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // Preset names
  // ---------------------------------------------------------------------------
  it("accepts 'search' preset (200ms)", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "search"), {
      initialProps: { value: "a" },
    })
    rerender({ value: "b" })
    act(() => vi.advanceTimersByTime(199))
    expect(result.current).toBe("a") // not yet
    act(() => vi.advanceTimersByTime(1))
    expect(result.current).toBe("b") // now
  })

  it("accepts 'validation' preset (350ms)", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "validation"), {
      initialProps: { value: "a" },
    })
    rerender({ value: "b" })
    act(() => vi.advanceTimersByTime(349))
    expect(result.current).toBe("a")
    act(() => vi.advanceTimersByTime(1))
    expect(result.current).toBe("b")
  })

  // ---------------------------------------------------------------------------
  // Works with non-string types
  // ---------------------------------------------------------------------------
  it("works with numbers", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "search"), {
      initialProps: { value: 1 },
    })
    rerender({ value: 42 })
    act(() => vi.advanceTimersByTime(200))
    expect(result.current).toBe(42)
  })

  it("works with objects (by reference)", () => {
    const obj1 = { count: 1 }
    const obj2 = { count: 2 }
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, "search"), {
      initialProps: { value: obj1 },
    })
    rerender({ value: obj2 })
    act(() => vi.advanceTimersByTime(200))
    expect(result.current).toBe(obj2)
  })

  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------
  it("clears the timeout on unmount", () => {
    const { rerender, unmount } = renderHook(({ value }) => useDebounced(value, "search"), {
      initialProps: { value: "initial" },
    })
    rerender({ value: "updated" })
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    act(() => vi.advanceTimersByTime(200))
    expect(vi.getTimerCount()).toBe(0)
  })
})
