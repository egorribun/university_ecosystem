import { useLayoutEffect, useRef } from "react"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useLocalStorage } from "../useLocalStorage"
import { logWarning } from "@/app/logger"

vi.mock("@/app/logger", () => ({
  logWarning: vi.fn(),
}))

describe("useLocalStorage edges", () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it("includes window.location.href in the StorageEvent dispatched by setValue", () => {
    const { result } = renderHook(() => useLocalStorage("url-key", ""))
    const events: StorageEvent[] = []
    const handler = (event: StorageEvent) => events.push(event)
    window.addEventListener("storage", handler)

    try {
      act(() => {
        result.current[1]("next")
      })
    } finally {
      window.removeEventListener("storage", handler)
    }

    const storageEvent = events.find((event) => event.key === "url-key")
    expect(storageEvent).toBeDefined()
    expect(storageEvent?.url).toBe(window.location.href)
  })

  it("does not dispatch a StorageEvent when localStorage.setItem throws", () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded")
    })
    const events: StorageEvent[] = []
    const handler = (event: StorageEvent) => events.push(event)
    window.addEventListener("storage", handler)
    const { result } = renderHook(() => useLocalStorage("no-event-write-err", "initial"))

    try {
      act(() => {
        result.current[1]("updated")
      })
    } finally {
      window.removeEventListener("storage", handler)
      setItemSpy.mockRestore()
    }

    expect(result.current[0]).toBe("updated")
    expect(events.filter((event) => event.key === "no-event-write-err")).toHaveLength(0)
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

  it("syncs undefined string from a StorageEvent without logging a warning", () => {
    const { result } = renderHook(() => useLocalStorage<string | undefined>("undef-sync", "init"))

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "undef-sync",
          newValue: "undefined",
        })
      )
    })

    expect(result.current[0]).toBeUndefined()
    expect(logWarning).not.toHaveBeenCalled()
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

  it("uses the updated initialValue for removeValue when key is unchanged", () => {
    const { result, rerender } = renderHook(
      ({ initial }: { initial: string }) => useLocalStorage("same-key-rm", initial),
      { initialProps: { initial: "init-a" } }
    )

    act(() => {
      result.current[1]("saved")
    })
    rerender({ initial: "init-b" })

    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("remove failed")
    })
    try {
      act(() => {
        result.current[2]()
      })
    } finally {
      removeItemSpy.mockRestore()
    }

    expect(result.current[0]).toBe("init-b")
  })

  it("uses the updated initialValue for StorageEvent resets when key is unchanged", () => {
    const { result, rerender } = renderHook(
      ({ initial }: { initial: string }) => useLocalStorage("same-key-sync", initial),
      { initialProps: { initial: "init-a" } }
    )

    act(() => {
      result.current[1]("saved")
    })
    rerender({ initial: "init-b" })

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "same-key-sync", newValue: null }))
    })
    expect(result.current[0]).toBe("init-b")

    act(() => {
      result.current[1]("saved-again")
    })
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }))
    })
    expect(result.current[0]).toBe("init-b")
  })

  it("runs a lazy initialValue only on mount across same-key rerenders and updates", () => {
    const initializer = vi.fn(() => "lazy")
    const { result, rerender } = renderHook(
      ({ initial }: { initial: () => string }) => useLocalStorage("lazy-mount-only", initial),
      { initialProps: { initial: initializer } }
    )
    const callsAfterMount = initializer.mock.calls.length
    expect(callsAfterMount).toBeGreaterThanOrEqual(1)

    rerender({ initial: initializer })
    act(() => {
      result.current[1]("updated")
    })

    expect(result.current[0]).toBe("updated")
    expect(initializer).toHaveBeenCalledTimes(callsAfterMount)
  })

  it("starts a mount useLayoutEffect function update from the initial stored value", () => {
    localStorage.setItem("layout-init-key", JSON.stringify(5))
    const { result } = renderHook(() => {
      const [value, setValue] = useLocalStorage("layout-init-key", 0)
      const didUpdate = useRef(false)
      useLayoutEffect(() => {
        if (!didUpdate.current) {
          didUpdate.current = true
          setValue((prev) => prev + 1)
        }
      }, [setValue])
      return value
    })

    expect(result.current).toBe(6)
    expect(localStorage.getItem("layout-init-key")).toBe("6")
  })
})
