import { useEffect, useRef } from "react"
import type { Options as FocusTrapOptions } from "focus-trap"
import { createFocusTrap } from "focus-trap"

type InitialFocusTarget = FocusTrapOptions["initialFocus"]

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
  /** Allow clicks outside of the trap without deactivating it. */
  allowOutsideClick?: boolean
  /** Whether focus should return to the previously focused element. */
  returnFocus?: boolean
  /** Fallback element to receive focus when the opener is unavailable. */
  fallbackReturnFocus?: () => HTMLElement | null
  /** Whether Escape should deactivate the trap. */
  escapeDeactivates?: boolean
  /**
   * Answers Escape without releasing the trap, for a dialog that may stay open
   * (to ask about unsaved text, or while it saves). Replaces `escapeDeactivates`.
   */
  onEscape?: () => void
}

export default function useFocusTrap<T extends HTMLElement>({
  active,
  onDeactivate,
  onPause,
  onUnpause,
  initialFocus,
  allowOutsideClick = true,
  returnFocus = true,
  fallbackReturnFocus,
  escapeDeactivates = true,
  onEscape,
}: UseFocusTrapOptions) {
  const containerRef = useRef<T | null>(null)
  const deactivateRef = useRef(onDeactivate)
  const pauseRef = useRef(onPause)
  const unpauseRef = useRef(onUnpause)
  const escapeRef = useRef(onEscape)
  const fallbackReturnFocusRef = useRef(fallbackReturnFocus)
  const answersEscape = onEscape !== undefined
  const skipDeactivateRef = useRef(false)
  const initialFocusRef = useRef<InitialFocusTarget | undefined>(initialFocus)

  useEffect(() => {
    deactivateRef.current = onDeactivate
    pauseRef.current = onPause
    unpauseRef.current = onUnpause
    escapeRef.current = onEscape
    fallbackReturnFocusRef.current = fallbackReturnFocus
    initialFocusRef.current = initialFocus
  }, [onDeactivate, onPause, onUnpause, onEscape, fallbackReturnFocus, initialFocus])

  useEffect(() => {
    const container = containerRef.current
    if (!container || !active) {
      return undefined
    }

    const fallbackTarget = () => {
      if (container.tabIndex < 0) container.tabIndex = -1
      return container
    }

    // The element a dialog was opened from may be gone or disabled by the time it
    // closes (a menu item, a card that reloaded), or may never have had focus. The
    // focus then goes to the caller's fallback or page content instead of <body>.
    const returnTarget = (opener: HTMLElement | SVGElement) => {
      const doc = opener.ownerDocument
      if (opener !== doc.body && opener.isConnected && !opener.matches(":disabled")) return opener
      const customFallback = fallbackReturnFocusRef.current?.()
      const validCustomFallback =
        customFallback &&
        customFallback !== doc.body &&
        customFallback.isConnected &&
        !customFallback.matches(":disabled")
          ? customFallback
          : null
      const fallback = validCustomFallback ?? doc.getElementById("main-content")
      fallback?.focus({ preventScroll: true })
      return false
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
    } catch {
      return undefined
    }

    return () => {
      skipDeactivateRef.current = true
      trap.deactivate()
      skipDeactivateRef.current = false
    }
  }, [active, allowOutsideClick, escapeDeactivates, answersEscape, returnFocus])

  return containerRef
}
