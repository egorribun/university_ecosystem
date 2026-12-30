import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useLocalStorage } from "../useLocalStorage"

vi.mock("@/app/logger", () => ({ logWarning: vi.fn() }))

describe("useLocalStorage edges", () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it("starts a function update from a StorageEvent value in the same turn", () => {
    const { result } = renderHook(() => useLocalStorage("sync-turn-key", 0))
    const add = () => result.current[1]((value) => value + 1)

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "sync-turn-key", newValue: "10" }))
      add()
    })
    expect(result.current[0]).toBe(11)
    expect(localStorage.getItem("sync-turn-key")).toBe("11")

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "sync-turn-key", newValue: null }))
      add()
    })
    expect(result.current[0]).toBe(1)
    expect(localStorage.getItem("sync-turn-key")).toBe("1")

    act(() => {
      result.current[1](10)
    })
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }))
      add()
    })
    expect(result.current[0]).toBe(1)
    expect(localStorage.getItem("sync-turn-key")).toBe("1")
  })

  it("re-subscribes the storage listener when key changes", () => {
    const { result, rerender } = renderHook(
      ({ storageKey }: { storageKey: string }) => useLocalStorage(storageKey, "fallback"),
      { initialProps: { storageKey: "sub-a" } }
    )

    rerender({ storageKey: "sub-b" })

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "sub-a",
          newValue: JSON.stringify("from-old-key"),
        })
      )
    })
    expect(result.current[0]).toBe("fallback")

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "sub-b",
          newValue: JSON.stringify("from-new-key"),
        })
      )
    })
    expect(result.current[0]).toBe("from-new-key")
  })
})
