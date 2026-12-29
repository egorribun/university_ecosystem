import { useEffect, useState } from "react"

// Strategy-based delay presets.
// "search" (200ms)     — fast response for search-as-you-type UX
// "validation" (350ms) — avoids expensive server-side validation on every keystroke
const DELAY_PRESETS = {
  search: 200,
  validation: 350,
} as const

type DelayPreset = keyof typeof DELAY_PRESETS

/**
 * Debounces a value by the given strategy preset.
 *
 * @example
 * const dSearch = useDebounced(search, "search")   // 200ms — fast for search-as-you-type
 * const dEmail = useDebounced(email, "validation")  // 350ms — waits for typing pause
 */
export function useDebounced<T>(value: T, delay: DelayPreset) {
  const ms = DELAY_PRESETS[delay]
  const [v, setV] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return v
}
