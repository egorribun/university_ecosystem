import { useState, useCallback, useEffect } from "react"
import { logWarning } from "@/app/logger"

const IS_BROWSER = typeof window !== "undefined"

const deserializeValue = <T>(value: string): T =>
  value === "undefined" ? (undefined as unknown as T) : JSON.parse(value)

/**
 * A custom hook to manage state synchronized with localStorage.
 * Supports SSR, event synchronization across tabs/windows, and inside the same tab.
 *
 * @param key The localStorage key.
 * @param initialValue The initial value to be used if the key doesn't exist.
 */
export function useLocalStorage<T>(
  key: string,
  initialValue: T | (() => T)
): [T, (value: T | ((val: T) => T)) => void, () => void] {
  // Get value from storage, or fallback to initialValue
  // Wrapped in function to be used as useState initializer
  const readValue = useCallback((): T => {
    const initial = initialValue instanceof Function ? initialValue() : initialValue
    if (!IS_BROWSER) return initial

    try {
      const raw = window.localStorage.getItem(key)
      if (raw === null) {
        return initial
      }
      return deserializeValue<T>(raw)
    } catch (e) {
      logWarning(`[useLocalStorage] Error reading key "${key}":`, { error: e })
      return initial
    }
  }, [initialValue, key])

  const [storedValue, setStoredValue] = useState<T>(() => readValue())
  const [trackedKey, setTrackedKey] = useState(key)

  // Re-read storage when the key prop changes.
  if (trackedKey !== key) {
    setTrackedKey(key)
    setStoredValue(readValue())
  }

  // Return a wrapped version of useState's setter function that ...
  // ... persists the new value to localStorage without stale closures.
  const setValue = useCallback(
    (value: T | ((val: T) => T)) => {
      setStoredValue((prev) => {
        const valueToStore = value instanceof Function ? value(prev) : value
        try {
          const serialized = JSON.stringify(valueToStore)
          window.localStorage.setItem(key, serialized)

          // Dispatch storage event for same-tab sync. State setters returned by a
          // hook can only be invoked after a client mount; effects never run in SSR.
          window.dispatchEvent(
            new StorageEvent("storage", {
              key,
              newValue: serialized,
              url: window.location.href,
            })
          )
        } catch (e) {
          logWarning(`[useLocalStorage] Error setting key "${key}":`, { error: e })
        }
        return valueToStore
      })
    },
    [key]
  )

  const removeValue = useCallback(() => {
    try {
      setStoredValue(initialValue instanceof Function ? initialValue() : initialValue)
      window.localStorage.removeItem(key)
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          newValue: null,
          url: window.location.href,
        })
      )
    } catch (e) {
      logWarning(`[useLocalStorage] Error removing key "${key}":`, { error: e })
    }
  }, [key, initialValue])

  // Sync with other tabs/windows (including localStorage.clear() where e.key === null)
  useEffect(() => {
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === null) {
        setStoredValue(initialValue instanceof Function ? initialValue() : initialValue)
        return
      }
      if (e.key === key) {
        if (e.newValue === null) {
          // If local storage is cleared, we set it to initial value
          setStoredValue(initialValue instanceof Function ? initialValue() : initialValue)
        } else {
          try {
            setStoredValue(deserializeValue<T>(e.newValue))
          } catch (err) {
            logWarning("[useLocalStorage] Sync error", { error: err })
          }
        }
      }
    }

    // "storage" event only triggers on other tabs/windows by default
    // unless we manually dispatch it (which we do in setValue)
    window.addEventListener("storage", handleStorageChange)
    return () => window.removeEventListener("storage", handleStorageChange)
  }, [key, initialValue])

  return [storedValue, setValue, removeValue]
}
