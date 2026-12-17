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

  it("skips localStorage read when initializeWithValue=false", () => {
    localStorage.setItem("skip-key", JSON.stringify("stored"))
    const { result } = renderHook(() =>
      useLocalStorage("skip-key", "fallback", { initializeWithValue: false })
    )
    expect(result.current[0]).toBe("fallback")
  })

  it("uses a lazy initializer when initialization is deferred and a key is cleared", () => {
    const initializer = vi.fn(() => "lazy-fallback")
    const { result } = renderHook(() =>
      useLocalStorage("deferred-key", initializer, { initializeWithValue: false })
    )

    expect(result.current[0]).toBe("lazy-fallback")

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "deferred-key",
          newValue: null,
        })
      )
    })

    expect(result.current[0]).toBe("lazy-fallback")
    expect(initializer).toHaveBeenCalled()

    act(() => result.current[2]())
    expect(result.current[0]).toBe("lazy-fallback")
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
  // Custom serializer / deserializer
  // ---------------------------------------------------------------------------
  it("uses a custom serializer and deserializer", () => {
    const { result } = renderHook(() =>
      useLocalStorage<number[]>("custom-key", [], {
        serializer: (arr) => arr.join(","),
        deserializer: (str) => str.split(",").map(Number),
      })
    )

    act(() => {
      const [, setValue] = result.current
      setValue([1, 2, 3])
    })

    expect(localStorage.getItem("custom-key")).toBe("1,2,3")
    const [value] = result.current
    expect(value).toEqual([1, 2, 3])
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

  it("re-reads storage when key changes with initializeWithValue=true", () => {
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

  it("resets to plain or lazy initialValue when key changes with initializeWithValue=false", () => {
    localStorage.setItem("deferred-b", JSON.stringify("stored-b"))

    const plain = renderHook(
      ({ storageKey }: { storageKey: string }) =>
        useLocalStorage(storageKey, "plain-default", { initializeWithValue: false }),
      { initialProps: { storageKey: "deferred-a" } }
    )
    act(() => plain.result.current[1]("mutated"))
    expect(plain.result.current[0]).toBe("mutated")

    plain.rerender({ storageKey: "deferred-b" })
    expect(plain.result.current[0]).toBe("plain-default")

    const lazyInit = vi.fn(() => "lazy-default")
    const lazy = renderHook(
      ({ storageKey }: { storageKey: string }) =>
        useLocalStorage(storageKey, lazyInit, { initializeWithValue: false }),
      { initialProps: { storageKey: "deferred-a" } }
    )
    act(() => lazy.result.current[1]("mutated-lazy"))
    expect(lazy.result.current[0]).toBe("mutated-lazy")

    lazy.rerender({ storageKey: "deferred-b" })
    expect(lazy.result.current[0]).toBe("lazy-default")
    expect(lazyInit).toHaveBeenCalledTimes(2)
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

  it("uses updated custom serializer and key when props change before setValue", () => {
    const { result, rerender } = renderHook(
      ({ storageKey, serializer }: { storageKey: string; serializer: (v: string) => string }) =>
        useLocalStorage<string>(storageKey, "init", { serializer }),
      {
        initialProps: {
          storageKey: "ser-a",
          serializer: (v: string) => `v1:${v}`,
        },
      }
    )

    act(() => result.current[1]("one"))
    expect(localStorage.getItem("ser-a")).toBe("v1:one")

    rerender({
      storageKey: "ser-a",
      serializer: (v: string) => `v2:${v}`,
    })
    act(() => result.current[1]("two"))
    expect(localStorage.getItem("ser-a")).toBe("v2:two")

    rerender({
      storageKey: "ser-b",
      serializer: (v: string) => `v2:${v}`,
    })
    act(() => result.current[1]("three"))
    expect(localStorage.getItem("ser-b")).toBe("v2:three")
    expect(localStorage.getItem("ser-a")).toBe("v2:two")
  })

  it("uses updated deserializer, key, and initialValue for StorageEvent sync", () => {
    const { result, rerender } = renderHook(
      ({
        storageKey,
        initial,
        deserializer,
      }: {
        storageKey: string
        initial: string
        deserializer: (raw: string) => string
      }) => useLocalStorage(storageKey, initial, { deserializer }),
      {
        initialProps: {
          storageKey: "sync-a",
          initial: "init-a",
          deserializer: (raw: string) => `d1:${raw}`,
        },
      }
    )

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "sync-a", newValue: "x" }))
    })
    expect(result.current[0]).toBe("d1:x")

    rerender({
      storageKey: "sync-b",
      initial: "init-b",
      deserializer: (raw: string) => `d2:${raw}`,
    })

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "sync-a", newValue: "stale" }))
    })
    expect(result.current[0]).toBe("init-b")

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "sync-b", newValue: "y" }))
    })
    expect(result.current[0]).toBe("d2:y")

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "sync-b", newValue: null }))
    })
    expect(result.current[0]).toBe("init-b")
  })

  it("detaches the storage listener on unmount", () => {
    const deserializer = vi.fn((raw: string) => raw)
    const { unmount } = renderHook(() =>
      useLocalStorage("unmount-sync-key", "init", { deserializer })
    )

    unmount()

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "unmount-sync-key", newValue: "after-unmount" })
      )
    })
    expect(deserializer).not.toHaveBeenCalled()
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
})
