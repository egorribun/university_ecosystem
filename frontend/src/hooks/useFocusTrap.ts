import { useEffect, useRef } from "react"
import type { FocusTrap, Options as FocusTrapOptions } from "focus-trap"
import { createFocusTrap } from "focus-trap"

type InitialFocusTarget = FocusTrapOptions["initialFocus"]
type FallbackFocusTarget = FocusTrapOptions["fallbackFocus"]

export interface UseFocusTrapOptions {
  /** Whether the focus trap should be active. */
  active: boolean
  /** Callback invoked when the underlying trap deactivates. */
  onDeactivate?: () => void
  /** Called when another trap activates above this one and takes over focus. */
  onPause?: () => void
  /** Called when the trap above this one deactivates and focus returns here. */
  onUnpause?: () => void
  /** Element focused when the trap activates. */
  initialFocus?: InitialFocusTarget
  /** Fallback target if no focusable element is found. */
  fallbackFocus?: FallbackFocusTarget
  /** Allow clicks outside of the trap without deactivating it. */
  allowOutsideClick?: boolean
  /** Whether focus should return to the previously focused element. */
  returnFocus?: boolean
  /** Whether Escape should deactivate the trap. */
  escapeDeactivates?: boolean
  /**
   * Answers Escape without releasing the trap, for a dialog that may stay open
   * (to ask about unsaved text, or while it saves). Replaces `escapeDeactivates`.
   */
  onEscape?: () => void
}

// The element a dialog was opened from may be gone or disabled by the time it
// closes (a menu item, a card that reloaded), or may never have had focus. The
// focus then goes to the page content instead of being left on <body>.
const returnTarget = (opener: HTMLElement | SVGElement) => {
  if (opener !== document.body && opener.isConnected && !opener.matches(":disabled")) return opener
  document.getElementById("main-content")?.focus({ preventScroll: true })
  return false
}

export default function useFocusTrap<T extends HTMLElement>({
  active,
  onDeactivate,
  onPause,
  onUnpause,
  initialFocus,
  fallbackFocus,
  allowOutsideClick = true,
  returnFocus = true,
  escapeDeactivates = true,
  onEscape,
}: UseFocusTrapOptions) {
  const containerRef = useRef<T | null>(null)
  const trapRef = useRef<FocusTrap | null>(null)
  const deactivateRef = useRef(onDeactivate)
  const pauseRef = useRef(onPause)
  const unpauseRef = useRef(onUnpause)
  const escapeRef = useRef(onEscape)
  const answersEscape = onEscape !== undefined
  const skipDeactivateRef = useRef(false)
  const initialFocusRef = useRef<InitialFocusTarget | undefined>(initialFocus)
  const fallbackFocusRef = useRef<FallbackFocusTarget | undefined>(fallbackFocus)

  useEffect(() => {
    deactivateRef.current = onDeactivate
    pauseRef.current = onPause
    unpauseRef.current = onUnpause
    escapeRef.current = onEscape
    initialFocusRef.current = initialFocus
    fallbackFocusRef.current = fallbackFocus
  }, [onDeactivate, onPause, onUnpause, onEscape, initialFocus, fallbackFocus])

  useEffect(() => {
    const container = containerRef.current
    if (!container || !active) {
      return undefined
    }

    const fallbackTarget: FallbackFocusTarget = () => {
      const customFallback = fallbackFocusRef.current
      if (typeof customFallback === "function") {
        return customFallback()
      }
      if (customFallback !== undefined) {
        return customFallback
      }
      if (container.tabIndex < 0) container.tabIndex = -1
      return container
    }

    const options: FocusTrapOptions = {
      allowOutsideClick,
      escapeDeactivates: answersEscape
        ? (event) => {
            // Something inside, such as an open list, has answered this one.
            if (event.defaultPrevented) return false
            event.preventDefault()
            escapeRef.current!()
            return false
          }
        : escapeDeactivates
          ? (event) => !event.defaultPrevented
          : false,
      returnFocusOnDeactivate: returnFocus,
      setReturnFocus: returnTarget,
      fallbackFocus: fallbackTarget,
      tabbableOptions: { getShadowRoot: true },
    }

    // `!== undefined` (not truthy) — supports `initialFocus: false` to prevent auto-focus
    if (initialFocusRef.current !== undefined) options.initialFocus = initialFocusRef.current

    const trap = createFocusTrap(container, {
      ...options,
      onDeactivate: () => {
        if (skipDeactivateRef.current) return
        const callback = deactivateRef.current
        if (callback) callback()
      },
      // focus-trap keeps one stack of traps: activating another one pauses
      // this trap, and deactivating that one unpauses it again.
      onPause: () => pauseRef.current?.(),
      onUnpause: () => unpauseRef.current?.(),
    })

    try {
      trap.activate()
      trapRef.current = trap
    } catch {
      trapRef.current = null
      return undefined
    }

    return () => {
      skipDeactivateRef.current = true
      trap.deactivate()
      skipDeactivateRef.current = false
      trapRef.current = null
    }
  }, [active, allowOutsideClick, escapeDeactivates, answersEscape, returnFocus])

  return containerRef
}
