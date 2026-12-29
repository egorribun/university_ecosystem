import { renderHook, act } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useLocalStorage } from "../useLocalStorage"
import { logWarning } from "@/app/logger"

// Suppress expected warning logs in error-path tests
vi.mock("@/app/logger", () => ({
  logWarning: vi.fn(),
}))

describe("useLocalStorage", () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  afterEach(() => {
    localStorage.clear()
  })

  // ---------------------------------------------------------------------------
  // Initial value
  // ---------------------------------------------------------------------------
  it("returns the initialValue when no stored value exists", () => {
    const { result } = renderHook(() => useLocalStorage("test-key", "default"))
    const [value] = result.current
    expect(value).toBe("default")
  })

  it("reads an existing stored value on mount", () => {
    localStorage.setItem("pre-key", JSON.stringify(42))
    const { result } = renderHook(() => useLocalStorage("pre-key", 0))
    const [value] = result.current
    expect(value).toBe(42)
  })

  it("accepts an initializer function", () => {
    const { result } = renderHook(() => useLocalStorage("fn-key", () => "lazy"))
    const [value] = result.current
    expect(value).toBe("lazy")
  })

  // ---------------------------------------------------------------------------
  // setValue
  // ---------------------------------------------------------------------------
  it("updates state and persists to localStorage", () => {
    const { result } = renderHook(() => useLocalStorage("count-key", 0))

    act(() => {
      const [, setValue] = result.current
      setValue(10)
    })

    const [value] = result.current
    expect(value).toBe(10)
    expect(JSON.parse(localStorage.getItem("count-key")!)).toBe(10)
  })

  it("accepts a function updater (like useState)", () => {
    const { result } = renderHook(() => useLocalStorage("fn-update-key", 5))

    act(() => {
      const [, setValue] = result.current
      setValue((prev) => prev + 1)
    })

    const [value] = result.current
    expect(value).toBe(6)
  })

  it("dispatches a StorageEvent on setValue for cross-tab sync", () => {
    const { result } = renderHook(() => useLocalStorage("event-key", ""))
    const events: StorageEvent[] = []
    const handler = (e: StorageEvent) => events.push(e)
    window.addEventListener("storage", handler)

    act(() => {
      const [, setValue] = result.current
      setValue("new-val")
    })

    window.removeEventListener("storage", handler)
    const storageEvent = events.find((e) => e.key === "event-key")
    expect(storageEvent).toBeDefined()
    expect(storageEvent?.newValue).toBe(JSON.stringify("new-val"))
  })

  // A state updater runs at the next render and is dropped when the component
  // is gone by then, as when the page changes right after the write.
  it("persists a value written just before the component unmounts", () => {
    const { result, unmount } = renderHook(() => useLocalStorage("leaving-key", ""))
    const setValue = result.current[1]

    act(() => {
      setValue("first")
      setValue("last")
      unmount()
    })

    expect(localStorage.getItem("leaving-key")).toBe(JSON.stringify("last"))
  })

  it("starts a function update from the latest value, however it arrived", () => {
    const { result, rerender } = renderHook(
      ({ storageKey }: { storageKey: string }) => useLocalStorage(storageKey, 0),
      { initialProps: { storageKey: "chain-a" } }
    )
    const add = () => result.current[1]((value) => value + 1)

    act(() => {
      add()
      add()
    })
    expect(result.current[0]).toBe(2)

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "chain-a", newValue: "10" }))
    })
    act(add)
    expect(result.current[0]).toBe(11)

    act(() => {
      result.current[2]()
      add()
    })
    expect(result.current[0]).toBe(1)

    localStorage.setItem("chain-b", "40")
    rerender({ storageKey: "chain-b" })
    act(add)
    expect(result.current[0]).toBe(41)
    expect(localStorage.getItem("chain-b")).toBe("41")
  })

  // ---------------------------------------------------------------------------
  // removeValue
  // ---------------------------------------------------------------------------
  it("removes the key from localStorage and resets state to initialValue", () => {
    const { result } = renderHook(() => useLocalStorage("rm-key", "initial"))

    act(() => {
      const [, setValue] = result.current
      setValue("changed")
    })

    act(() => {
      const [, , removeValue] = result.current
      removeValue()
    })

    const [value] = result.current
    expect(value).toBe("initial")
    expect(localStorage.getItem("rm-key")).toBeNull()
  })

  // ---------------------------------------------------------------------------
  // Cross-tab sync via StorageEvent
  // ---------------------------------------------------------------------------
  it("reacts to external StorageEvent with a new value", () => {
    const { result } = renderHook(() => useLocalStorage("sync-key", "old"))

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "sync-key",
          newValue: JSON.stringify("from-other-tab"),
        })
      )
    })

    const [value] = result.current
    expect(value).toBe("from-other-tab")
  })

  it("resets to initialValue when StorageEvent newValue is null (key cleared)", () => {
    const { result } = renderHook(() => useLocalStorage("cleared-key", "fallback"))

    act(() => {
      const [, setValue] = result.current
      setValue("something")
    })

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "cleared-key",
          newValue: null,
        })
      )
    })

    const [value] = result.current
    expect(value).toBe("fallback")
  })

  it("ignores StorageEvent for a different key", () => {
    const { result } = renderHook(() => useLocalStorage("my-key", "original"))

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "other-key",
          newValue: JSON.stringify("unrelated"),
        })
      )
    })

    const [value] = result.current
    expect(value).toBe("original")
  })

  // ---------------------------------------------------------------------------
  // Error handling branches
  // ---------------------------------------------------------------------------
  it("gracefully catches read errors and logs them", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Simulated localStorage read failure")
    })
    const { result } = renderHook(() => useLocalStorage("fail-read-key", "fallback"))
    expect(result.current[0]).toBe("fallback")
  })

  it("gracefully catches write errors in setValue", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Simulated localStorage write failure")
    })
    const { result } = renderHook(() => useLocalStorage("fail-write-key", "initial"))
    act(() => {
      result.current[1]("updated")
    })
    // State should still be updated locally even if localStorage save fails
    expect(result.current[0]).toBe("updated")
  })

  it("gracefully catches errors in removeValue", () => {
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("Simulated localStorage remove failure")
    })
    const { result } = renderHook(() => useLocalStorage("fail-rm-key", "initial"))
    try {
      act(() => {
        result.current[2]()
      })
      expect(result.current[0]).toBe("initial")
    } finally {
      // setupTests clears shared ETag state after every test. Restore the
      // intentionally failing platform method before that cleanup runs so its
      // own warning remains a real diagnostic rather than test interference.
      removeItemSpy.mockRestore()
    }
  })

  it("handles deserialization undefined string", () => {
    localStorage.setItem("undef-key", "undefined")
    const { result } = renderHook(() => useLocalStorage("undef-key", "fallback"))
    expect(result.current[0]).toBeUndefined()
  })

  it("logs sync error during storage event if JSON parsing fails", () => {
    const { result } = renderHook(() => useLocalStorage<string | null>("sync-err-key", "initial"))
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "sync-err-key",
          newValue: "invalid { json",
        })
      )
    })
    // State remains unchanged on sync failure
    expect(result.current[0]).toBe("initial")
  })

  it("re-reads storage when key changes", () => {
    localStorage.setItem("key-a", JSON.stringify("alpha"))
    localStorage.setItem("key-b", JSON.stringify("beta"))

    const { result, rerender } = renderHook(
      ({ storageKey }: { storageKey: string }) => useLocalStorage(storageKey, "fallback"),
      { initialProps: { storageKey: "key-a" } }
    )
    expect(result.current[0]).toBe("alpha")

    rerender({ storageKey: "key-b" })
    expect(result.current[0]).toBe("beta")

    rerender({ storageKey: "key-missing" })
    expect(result.current[0]).toBe("fallback")
  })

  it("resets to plain or lazy initialValue on StorageEvent with key=null (storage.clear)", () => {
    const plain = renderHook(() => useLocalStorage("clear-plain-key", "plain-fallback"))
    act(() => plain.result.current[1]("updated-plain"))
    expect(plain.result.current[0]).toBe("updated-plain")

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }))
    })
    expect(plain.result.current[0]).toBe("plain-fallback")

    const lazyFallback = vi.fn(() => "lazy-fallback")
    const lazy = renderHook(() => useLocalStorage("clear-lazy-key", lazyFallback))
    act(() => lazy.result.current[1]("updated-lazy"))
    expect(lazy.result.current[0]).toBe("updated-lazy")

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }))
    })
    expect(lazy.result.current[0]).toBe("lazy-fallback")
  })

  it("detaches the storage listener on unmount", () => {
    const parseSpy = vi.spyOn(JSON, "parse")
    const { unmount } = renderHook(() => useLocalStorage("unmount-sync-key", "init"))

    unmount()
    parseSpy.mockClear()

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "unmount-sync-key", newValue: '"after-unmount"' })
      )
    })
    expect(parseSpy).not.toHaveBeenCalled()
  })

  it("removes the updated key and resets to the updated initialValue after prop changes", () => {
    localStorage.setItem("rm-a", JSON.stringify("val-a"))
    localStorage.setItem("rm-b", JSON.stringify("val-b"))

    const { result, rerender } = renderHook(
      ({ storageKey, initial }: { storageKey: string; initial: string }) =>
        useLocalStorage(storageKey, initial),
      { initialProps: { storageKey: "rm-a", initial: "init-a" } }
    )
    expect(result.current[0]).toBe("val-a")

    rerender({ storageKey: "rm-b", initial: "init-b" })
    expect(result.current[0]).toBe("val-b")

    act(() => result.current[2]())
    expect(result.current[0]).toBe("init-b")
    expect(localStorage.getItem("rm-b")).toBeNull()
    expect(localStorage.getItem("rm-a")).toBe(JSON.stringify("val-a"))
  })

  it("dispatches a keyed StorageEvent on removeValue without resetting unrelated keys", () => {
    const first = renderHook(() => useLocalStorage("rm-sync-key", "first-init"))
    const peer = renderHook(() => useLocalStorage("rm-sync-key", "peer-init"))
    const unrelated = renderHook(() => useLocalStorage("unrelated-key", "other-init"))

    act(() => {
      first.result.current[1]("changed")
      unrelated.result.current[1]("keep-me")
    })
    expect(peer.result.current[0]).toBe("changed")
    expect(unrelated.result.current[0]).toBe("keep-me")

    const events: StorageEvent[] = []
    const handler = (event: StorageEvent) => events.push(event)
    window.addEventListener("storage", handler)

    try {
      act(() => first.result.current[2]())
    } finally {
      window.removeEventListener("storage", handler)
    }

    expect(peer.result.current[0]).toBe("peer-init")
    expect(unrelated.result.current[0]).toBe("keep-me")

    const removeEvent = events.find((event) => event.key === "rm-sync-key")
    expect(removeEvent).toBeDefined()
    expect(removeEvent?.newValue).toBeNull()
    expect(removeEvent?.url).toBe(window.location.href)
  })

  it("logs warning details on read, write, remove, and sync errors and resets state when remove fails", () => {
    const readError = new Error("read failed")
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw readError
    })
    try {
      const readHook = renderHook(() => useLocalStorage("read-err-key", "fallback"))
      expect(readHook.result.current[0]).toBe("fallback")
      expect(logWarning).toHaveBeenCalledWith(
        '[useLocalStorage] Error reading key "read-err-key":',
        { error: readError }
      )
      readHook.unmount()
    } finally {
      getItemSpy.mockRestore()
    }

    vi.mocked(logWarning).mockClear()
    const writeError = new Error("write failed")
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw writeError
    })
    try {
      const writeHook = renderHook(() => useLocalStorage("write-err-key", "initial"))
      act(() => writeHook.result.current[1]("next"))
      expect(writeHook.result.current[0]).toBe("next")
      expect(logWarning).toHaveBeenCalledWith(
        '[useLocalStorage] Error setting key "write-err-key":',
        { error: writeError }
      )
      writeHook.unmount()
    } finally {
      setItemSpy.mockRestore()
    }

    vi.mocked(logWarning).mockClear()
    const removeHook = renderHook(() => useLocalStorage("remove-err-key", "initial"))
    act(() => removeHook.result.current[1]("modified"))
    expect(removeHook.result.current[0]).toBe("modified")

    const removeError = new Error("remove failed")
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw removeError
    })
    try {
      act(() => removeHook.result.current[2]())
      expect(removeHook.result.current[0]).toBe("initial")
      expect(logWarning).toHaveBeenCalledWith(
        '[useLocalStorage] Error removing key "remove-err-key":',
        { error: removeError }
      )
    } finally {
      removeItemSpy.mockRestore()
      removeHook.unmount()
    }

    vi.mocked(logWarning).mockClear()
    const syncHook = renderHook(() => useLocalStorage("sync-err-detail-key", "initial"))
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "sync-err-detail-key",
          newValue: "{invalid",
        })
      )
    })
    expect(syncHook.result.current[0]).toBe("initial")
    expect(logWarning).toHaveBeenCalledWith("[useLocalStorage] Sync error", {
      error: expect.any(SyntaxError),
    })
    syncHook.unmount()
  })

  it("asks a lazy initial value again after a removal here or in another tab", () => {
    const { result } = renderHook(() => useLocalStorage("lazy-key", () => "lazy"))

    act(() => result.current[1]("changed"))
    act(() => result.current[2]())
    expect(result.current[0]).toBe("lazy")

    act(() => result.current[1]("changed again"))
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "lazy-key", newValue: null }))
    })
    expect(result.current[0]).toBe("lazy")
  })
})
